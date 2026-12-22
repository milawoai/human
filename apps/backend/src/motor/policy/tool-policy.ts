import type Sqlite from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { ToolCaller } from '../invocations/tool-invocation-ledger';
import type { ToolDescriptor, ToolCapability } from '../motor-tool-runner/core/tool-descriptor';

const actors = ['user', 'agent', 'automation', 'system'] as const;
type Actor = ToolCaller['principal'];
type Mode = 'allow' | 'ask' | 'deny';
const defaults = {
  'public-read': ['allow', 'allow', 'allow', 'allow'],
  'controlled-write': ['allow', 'allow', 'allow', 'deny'],
  'bulk-write': ['allow', 'ask', 'deny', 'deny'],
  'private-read': ['allow', 'deny', 'deny', 'deny'],
  internal: ['deny', 'deny', 'deny', 'allow'],
} as const;
export interface PolicyDeclaration {
  audience?: readonly Actor[];
  risk?: keyof typeof defaults;
  /** Names of string inputs referring to existing directories or regular files. */
  pathFields?: readonly string[];
}

export function validPolicy(
  c: PolicyDeclaration & {
    parameters?: Record<string, unknown>;
    parametersSchema?: Record<string, unknown>;
  },
) {
  const fields = c.pathFields;
  const schema = c.parametersSchema ?? c.parameters;
  if (c.risk === 'controlled-write' && !fields?.length) return false;
  return (
    (c.risk === undefined || (typeof c.risk === 'string' && Object.hasOwn(defaults, c.risk))) &&
    (c.audience === undefined ||
      (Array.isArray(c.audience) && c.audience.every((a) => actors.includes(a)))) &&
    (c.pathFields === undefined ||
      (Array.isArray(fields) &&
        fields.length > 0 &&
        new Set(fields).size === fields.length &&
        fields.every(
          (k) =>
            typeof k === 'string' &&
            !!k.trim() &&
            !!schema &&
            Object.hasOwn(schema, k) &&
            (schema[k] as { type?: unknown } | undefined)?.type === 'string',
        )))
  );
}

export function digest(params: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(params, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest('hex');
}

function logicalRequest(caller: ToolCaller, session?: string) {
  if (caller.principal === 'agent') return JSON.stringify(['agent', session, caller.runId]);
  if (caller.principal === 'automation') return JSON.stringify(['automation', session, caller.ruleId]);
  return null;
}

type Grant = { mode: Mode; directory: string | null; revision: string };
type Pending = { view: object; finish: (allow: boolean) => void };
export class ToolPolicy {
  private pending = new Map<string, Pending>();
  constructor(
    private db: Sqlite.Database,
    private scope: string,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS tool_grants (
      scope TEXT, target TEXT, mode TEXT NOT NULL, directory TEXT, revision TEXT NOT NULL,
      PRIMARY KEY(scope,target));
      CREATE TABLE IF NOT EXISTS tool_suppressions (
      scope TEXT, request TEXT, invocation TEXT, tool TEXT, capability TEXT, args_digest TEXT, stopped_at INTEGER,
      PRIMARY KEY(scope,request,invocation));`);
    const columns = db.pragma('table_info(tool_suppressions)') as { name: string }[];
    if (!columns.some((column) => column.name === 'ended_at'))
      db.exec('ALTER TABLE tool_suppressions ADD COLUMN ended_at INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS suppression_expiry ON tool_suppressions(scope, ended_at)');
  }

  // Only the enclosing run or trigger can start the retention clock, never an individual tool call.
  finishRequest(caller: ToolCaller, session: string) {
    const key = logicalRequest(caller, session);
    if (!key) return;
    this.db
      .prepare(
        `UPDATE tool_suppressions SET ended_at=?
      WHERE scope=? AND request=? AND ended_at IS NULL AND EXISTS (
        SELECT 1 FROM tool_invocations WHERE invocation_id=tool_suppressions.invocation
        AND scope_key=tool_suppressions.scope AND state='cancelled' AND finished_at IS NOT NULL)`,
      )
      .run(Date.now(), this.scope, key);
  }

  suppress(
    id: string,
    req: { caller: ToolCaller; sessionId?: string; toolId: string; capability: string; argsDigest?: string },
  ) {
    const key = logicalRequest(req.caller, req.sessionId);
    if (!key) return false;
    this.db
      .prepare(
        'INSERT OR IGNORE INTO tool_suppressions (scope,request,invocation,tool,capability,args_digest,stopped_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(this.scope, key, id, req.toolId, req.capability, req.argsDigest, Date.now());
    return true;
  }

  resume(id: string) {
    return this.db.prepare('DELETE FROM tool_suppressions WHERE scope=? AND invocation=?').run(this.scope, id)
      .changes;
  }

  private key(t: ToolDescriptor, c: ToolCapability, a: Actor) {
    return JSON.stringify([
      ...(t.origin === 'development' ? ['development', t.developmentRegistration] : []),
      t.id,
      t.version,
      c.name,
      c.job?.version,
      a,
      c.risk,
      c.audience,
      c.pathFields,
      c.resources,
    ]);
  }

  grant(t: ToolDescriptor, c: ToolCapability, a: Actor): Grant {
    const deny: Grant = { mode: 'deny', directory: null, revision: '' };
    if (!validPolicy(c) || !actors.includes(a) || (c.audience && !c.audience.includes(a))) return deny;
    const mode = defaults[c.risk ?? 'public-read'][actors.indexOf(a)];
    if (mode === 'deny') return deny;
    const stored = this.db
      .prepare('SELECT mode,directory,revision FROM tool_grants WHERE scope=? AND target=?')
      .get(this.scope, this.key(t, c, a)) as Grant | undefined;
    if (stored) return stored;
    return c.risk === 'controlled-write' && a !== 'user' ? deny : { ...deny, mode };
  }

  describe(t: ToolDescriptor, c: ToolCapability) {
    return {
      toolId: t.id,
      version: t.version,
      capability: c.name,
      risk: c.risk ?? 'legacy',
      audience: c.audience ?? actors,
      grants: Object.fromEntries(actors.map((a) => [a, this.grant(t, c, a)])),
    };
  }

  applyEnableGrants(t: ToolDescriptor, rows: unknown) {
    if (!Array.isArray(rows) || rows.length !== t.capabilities.length) throw Error('INVALID_INPUT');
    this.db.transaction(() => {
      const remaining = new Map(t.capabilities.map(c => [c.name, c]));
      for (const row of rows) {
        const cap = remaining.get(row?.capability);
        if (!cap) throw Error('INVALID_INPUT');
        remaining.delete(cap.name);
        for (const actor of ['user', 'agent', 'automation'] as const) {
          const mode = row[actor];
          const scoped = actor !== 'user' && mode !== 'deny' && cap.risk === 'controlled-write';
          this.set(t, cap, actor, mode, scoped ? row.directory : undefined);
        }
      }
    })();
  }

  set(t: ToolDescriptor, c: ToolCapability, a: Actor, mode: Mode, directory?: string) {
    if (
      !validPolicy(c) ||
      !actors.includes(a) ||
      !['allow', 'ask', 'deny'].includes(mode) ||
      (mode !== 'deny' &&
        ((c.audience && !c.audience.includes(a)) ||
          defaults[c.risk ?? 'public-read'][actors.indexOf(a)] === 'deny'))
    )
      throw Error('INVALID_INPUT');
    if (mode === 'allow' && c.risk === 'bulk-write' && a === 'agent') throw Error('INVALID_INPUT');
    const scoped = mode !== 'deny' && a !== 'user' && c.risk === 'controlled-write';
    if (
      (scoped && !directory) ||
      (directory !== undefined &&
        (!c.pathFields?.length || typeof directory !== 'string' || !isAbsolute(directory)))
    )
      throw Error('INVALID_INPUT');
    let root: string | null = null;
    if (directory) {
      try {
        root = realpathSync.native(directory);
        if (!statSync(root).isDirectory()) throw Error();
      } catch {
        throw Error('INVALID_INPUT');
      }
    }
    this.db
      .prepare('INSERT OR REPLACE INTO tool_grants VALUES (?,?,?,?,?)')
      .run(this.scope, this.key(t, c, a), mode, root, randomUUID());
    return this.describe(t, c);
  }

  approvals() {
    return [...this.pending.values()].map((p) => p.view);
  }
  decide(id: string, allow: boolean) {
    const pending = this.pending.get(id);
    if (!pending || typeof allow !== 'boolean') throw Error('INVALID_INPUT');
    pending.finish(allow);
    return true;
  }

  authorize(
    t: ToolDescriptor,
    c: ToolCapability,
    caller: ToolCaller,
    session: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const key = logicalRequest(caller, session);
    const argsDigest = digest(params);
    const grant = this.grant(t, c, caller.principal);
    const target = this.key(t, c, caller.principal);
    const check = () => {
      if (
        key &&
        this.db.prepare('SELECT 1 FROM tool_suppressions WHERE scope=? AND request=?').get(this.scope, key)
      )
        throw Error('USER_STOPPED');
      const current = this.grant(t, c, caller.principal);
      if (
        current.mode === 'deny' ||
        grant.revision !== current.revision ||
        target !== this.key(t, c, caller.principal) ||
        argsDigest !== digest(params)
      )
        throw Error('PERMISSION_DENIED');
      if (grant.directory || c.risk === 'controlled-write')
        for (const field of c.pathFields ?? []) {
          const value = params[field];
          try {
            if (typeof value !== 'string' || !isAbsolute(value)) throw Error();
            const targetPath = realpathSync.native(value);
            const stat = statSync(targetPath);
            if (!stat.isDirectory() && !stat.isFile()) throw Error();
            if (!grant.directory) continue;
            if (realpathSync.native(grant.directory) !== grant.directory) throw Error();
            const path = relative(grant.directory, targetPath);
            if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw Error();
          } catch {
            throw Error('PERMISSION_DENIED');
          }
        }
    };
    check();
    if (grant.mode === 'ask') {
      const id = randomUUID();
      return new Promise<boolean>((resolve) => {
        const abort = () => finish(false);
        const timer = setTimeout(abort, 60000);
        const finish = (ok: boolean) => {
          this.pending.delete(id);
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          resolve(ok);
        };
        this.pending.set(id, {
          view: {
            id,
            toolId: t.id,
            version: t.version,
            capability: c.name,
            caller,
            session,
            argsDigest,
            directory: grant.directory,
            resources: c.resources,
            params: structuredClone(params),
          },
          finish,
        });
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }).then((allowed) => {
        if (!allowed) throw Error('PERMISSION_DENIED');
        check();
        return check;
      });
    }
    return check;
  }
}
