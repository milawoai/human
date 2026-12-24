import { execFileSync, type ChildProcess } from 'node:child_process';
import type { Database } from 'better-sqlite3';
import type { MotorResourcePool } from '../../resources/resource-pool.service';
import { runtimeIdentity } from '../../../runtime/identity';

export type ProcessIdentity = { pid: number; pgid: number; startTime: string };
type Owned = ProcessIdentity & { tool: string; host: string };

// Missing process information never authorizes a signal. No lookup by port.
export function identifyProcess(pid: number): ProcessIdentity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    const line = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pgid=', '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 1200,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (match && Number.isFinite(Date.parse(match[2])))
      return { pid, pgid: Number(match[1]), startTime: match[2] };
  } catch {
    /* inaccessible or already exited */
  }
}

export class ToolProcesses {
  private pool?: MotorResourcePool;
  constructor(
    private db: Database,
    private scope: string,
    private identify: (pid: number) => ProcessIdentity | undefined = identifyProcess,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS tool_runtime_processes(
      scope TEXT,tool TEXT,host TEXT,pid INTEGER,pgid INTEGER,startTime TEXT,PRIMARY KEY(scope,tool));
      CREATE TABLE IF NOT EXISTS tool_runtime_pauses(scope TEXT,tool TEXT,PRIMARY KEY(scope,tool));`);
  }

  paused(tool: string) {
    return !!this.db
      .prepare('SELECT 1 FROM tool_runtime_pauses WHERE scope=? AND tool=?')
      .get(this.scope, tool);
  }

  pause(tool: string, paused: boolean) {
    this.db
      .prepare(
        paused
          ? 'INSERT OR IGNORE INTO tool_runtime_pauses VALUES (?,?)'
          : 'DELETE FROM tool_runtime_pauses WHERE scope=? AND tool=?',
      )
      .run(this.scope, tool);
  }

  private matches(row: Owned) {
    const now = this.identify(row.pid);
    return !!now && now.pid === row.pid && now.startTime === row.startTime && now.pgid === row.pgid;
  }

  reconcile(pool: MotorResourcePool) {
    this.pool = pool;
    const rows = this.db
      .prepare('SELECT * FROM tool_runtime_processes WHERE scope=?')
      .all(this.scope) as Owned[];
    for (const row of rows) {
      if (row.host === runtimeIdentity.instanceId) continue;
      // An orphan is never adopted automatically, even when its identity matches.
      this.fence(row.tool, this.matches(row) ? '旧宿主进程待接管' : '旧进程归属无法确认');
    }
    const unknown = this.db
      .prepare(
        `SELECT DISTINCT tool_id FROM tool_invocations
      WHERE scope_key=? AND state='unknown' AND error_code IN ('HOST_LOST','HOST_CLOSED')`,
      )
      .pluck()
      .all(this.scope) as string[];
    for (const id of unknown) this.fence(id, '上次执行未确认退出');
  }

  review(tool: string) {
    const row = this.db
      .prepare('SELECT * FROM tool_runtime_processes WHERE scope=? AND tool=?')
      .get(this.scope, tool) as Owned | undefined;
    const pending = this.db
      .prepare(
        `SELECT invocation_id FROM tool_invocations WHERE scope_key=? AND tool_id=?
      AND state='unknown' AND error_code IN ('HOST_LOST','HOST_CLOSED')`,
      )
      .pluck()
      .all(this.scope, tool);
    return {
      owned: row
        ? {
            pid: row.pid,
            pgid: row.pgid,
            startTime: row.startTime,
            hostInstanceId: row.host,
            verified: this.matches(row),
          }
        : null,
      pending,
      fenced: !!this.pool?.inspect('instance:' + tool).fenced,
    };
  }

  // The Owner must independently verify external effects. Never kill or replay here.
  acknowledge(tool: string, confirm: unknown) {
    if (confirm !== true || !this.pool) throw Error('INVALID_PACKAGE_REQUEST');
    const { owned, pending } = this.review(tool);
    if (owned) {
      if (owned.hostInstanceId === runtimeIdentity.instanceId || owned.verified) throw Error('TOOL_BUSY');
      // Refuse uncertainty (including EPERM), even with explicit confirmation.
      const now = this.identify(owned.pid);
      if (!now) {
        try {
          process.kill(owned.pid, 0);
          throw Error('TOOL_BUSY');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw Error('TOOL_BUSY');
        }
      } else if (now.startTime === owned.startTime) throw Error('TOOL_BUSY');
    }
    if (!owned && !pending.length) throw Error('TOOL_UNAVAILABLE');
    this.db.transaction(() => {
      if (owned)
        this.db
          .prepare(
            'DELETE FROM tool_runtime_processes WHERE scope=? AND tool=? AND host=? AND pid=? AND startTime=?',
          )
          .run(this.scope, tool, owned.hostInstanceId, owned.pid, owned.startTime);
      const resolve = this.db.prepare(
        "UPDATE tool_invocations SET error_code='HOST_LOSS_REVIEWED' WHERE scope_key=? AND invocation_id=? AND state='unknown'",
      );
      for (const id of pending) resolve.run(this.scope, id);
    })();
    this.pool.clearFence('runtime:' + tool);
    return this.review(tool);
  }

  private fence(id: string, label: string) {
    this.pool?.installFence('runtime:' + id, 'instance:' + id, label);
  }

  /** Only for a host-spawned detached group leader. Close alone cannot prove group exit. */
  trackManaged(tool: string, child: ChildProcess) {
    const identity = child.pid && this.identify(child.pid);
    const fail = () => {
      this.fence(tool, '受管进程登记失败');
      throw Error('SERVICE_IDENTITY_UNKNOWN');
    };
    if (!identity || identity.pid !== child.pid || identity.pgid !== identity.pid || identity.pid <= 1) {
      return fail();
    }
    const row = { ...identity, host: runtimeIdentity.instanceId, tool };
    const values = [this.scope, tool, row.host, row.pid, row.pgid, row.startTime];
    const where = 'scope=? AND tool=? AND host=? AND pid=? AND pgid=? AND startTime=?';
    try {
      this.db.prepare('INSERT INTO tool_runtime_processes VALUES (?,?,?,?,?,?)').run(...values);
    } catch {
      return fail();
    }
    let released = false;
    return {
      signal: (signal: 'SIGTERM' | 'SIGKILL') => {
        if (released || child.exitCode !== null || child.signalCode !== null) return false;
        try {
          if (this.db.prepare('SELECT 1 FROM tool_runtime_processes WHERE ' + where).get(...values)
            && this.matches(row) && process.kill(-row.pgid, signal)) return true;
        } catch {
          // Lost identity or permission is never evidence of termination.
        }
        this.fence(tool, '受管进程身份或信号发送失败');
        return false;
      },
      confirmGone: () => {
        if (released) return true;
        if (child.exitCode === null && child.signalCode === null) return false;
        try {
          process.kill(-row.pgid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
        }
        released = this.db.prepare('DELETE FROM tool_runtime_processes WHERE ' + where)
          .run(...values).changes === 1;
        return released;
      },
    };
  }

  track(tool: string, child: ChildProcess) {
    const identity = child.pid && this.identify(child.pid);
    if (!identity) {
      this.fence(tool, '进程身份不可读');
      return false;
    }
    const { pid, pgid, startTime } = identity;
    this.db
      .prepare('INSERT INTO tool_runtime_processes VALUES (?,?,?,?,?,?)')
      .run(this.scope, tool, runtimeIdentity.instanceId, pid, pgid, startTime);
    child.once('close', () => {
      if (!this.db.open) return;
      this.db
        .prepare(
          'DELETE FROM tool_runtime_processes WHERE scope=? AND tool=? AND host=? AND pid=? AND startTime=?',
        )
        .run(this.scope, tool, runtimeIdentity.instanceId, pid, startTime);
    });
    return true;
  }

  async stop(tool: string, child: ChildProcess) {
    const row = this.db
      .prepare('SELECT * FROM tool_runtime_processes WHERE scope=? AND tool=?')
      .get(this.scope, tool) as Owned | undefined;
    if (
      !row ||
      row.host !== runtimeIdentity.instanceId ||
      row.pid !== child.pid ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      !this.matches(row)
    ) {
      this.fence(tool, '停止前进程身份核验失败');
      return false;
    }
    const closed = await new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        child.off('close', onClose);
        resolve(ok);
      };
      const onClose = () => done(true);
      const timer = setTimeout(() => done(false), 3000);
      child.once('close', onClose);
      try {
        if (!child.kill('SIGTERM')) done(false);
      } catch {
        done(false);
      }
    });
    if (!closed) this.fence(tool, '等待进程退出超时');
    return closed;
  }
}
