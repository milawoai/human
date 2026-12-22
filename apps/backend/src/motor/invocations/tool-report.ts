import type { Database } from 'better-sqlite3';
import { mkdirSync, readdirSync, unlinkSync, writeFileSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const sensitive = /token|secret|password|passwd|credential|cookie|authorization|bearer|api[_-]?key|private[_-]?key|signature/i;
export type ReportPolicy = { inputs: Record<string, unknown>; fields?: Record<string, unknown>; outputs?: Record<string, unknown> };

export function reportSummary(policy: ReportPolicy, message?: string, data?: unknown) {
  // Inputs are used only to remove echoed values. Never serialize the request or nested provider data.
  const values = Object.entries(policy.inputs).filter(([, v]) => typeof v === 'string' && !!v);
  function clean(value: string) {
    if (value.length > 65536) return '[内容过长]';
    let text = value.split(/[\r\n]/, 1)[0].replace(/[\x00-\x1f\x7f]/g, '');
    for (const [name, raw] of values) {
      if (text.length > 65536) return '[内容过长]';
      const input = String(raw);
      const meta = policy.fields?.[name] as { sensitive?: boolean; pathKind?: string } | undefined;
      if (!message && meta?.pathKind && !meta.sensitive && !sensitive.test(name)) continue;
      if (input.length >= 4 || text === input || meta?.sensitive || sensitive.test(name))
        text = text.replaceAll(input, '[输入]');
    }
    return text.replace(/\b[a-z]+:\/\/\S+/gi, '[链接]')
      .replace(/(?:cookie|authorization|bearer|password|passwd|token|secret|api[_-]?key|signature|credential)\b.*/i, '[已隐藏]')
      .slice(0, 1100).replace(/\S*[?=&@]\S*/g, '[已隐藏]');
  }
  const output: Record<string, unknown> = Object.create(null);
  for (const [key, meta] of Object.entries(policy.outputs ?? {}).slice(0, 24)) {
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, key)) continue;
    const value = (data as Record<string, unknown>)[key];
    if (sensitive.test(key) || (meta as { sensitive?: boolean } | null)?.sensitive) continue;
    if (typeof value === 'string') output[key] = clean(value);
    else if (typeof value === 'boolean' || typeof value === 'number') output[key] = value;
  }
  return { detail: message ? clean(message) : undefined, output };
}

function location(database: string, scope: string, finishedAt: number, id: string) {
  return join(dirname(database), 'tool-reports', scope, finishedAt + '-' + id + '.json');
}

export function readToolReport(database: string, scope: string, finishedAt: number, id: string) {
  try {
    const path = location(database, scope, finishedAt, id);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 128 * 1024) return;
    const report = JSON.parse(readFileSync(path, 'utf8'));
    if (report.invocationId !== id) return;
    const output = Object.fromEntries(Object.entries(report.output ?? {}).filter(([, v]) =>
      typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'));
    return { path, detail: typeof report.detail === 'string' ? report.detail : undefined, output };
  } catch { /* expired or unavailable */ }
}

export function saveToolReport(database: string, scope: string, report: {
  invocationId: string; startedAt: number; finishedAt: number; elapsedMs: number;
  toolId: string; capability: string; jobId: string | null; stepId: string | null;
  state: string; errorCode: string | null; detail?: string; output: Record<string, unknown>;
}) {
  const file = location(database, scope, report.finishedAt, report.invocationId);
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    const files = readdirSync(directory).filter(name => /^\d{13}-[0-9a-f-]{36}\.json$/.test(name)).sort();
    for (const old of files.slice(0, -100)) unlinkSync(join(directory, old));
  } catch {
    console.warn('工具报告清理失败');
  }
  return file;
}

// The Job tombstone is committed before filesystem cleanup. Retrying at startup is safe.
export function cleanupDeletedReports(db: Database, scope: string) {
  if (db.memory || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tool_invocations'").get()) return;
  const directory = join(dirname(db.name), 'tool-reports', scope);
  try {
    const deleted = db.prepare(`SELECT 1 FROM tool_invocations i JOIN motor_job_deletions d
      ON d.job_id=i.job_id AND d.scope_key=i.scope_key WHERE i.scope_key=? AND i.invocation_id=?`);
    for (const name of readdirSync(directory)) {
      const match = /^\d{13}-([0-9a-f-]{36})\.json$/.exec(name);
      if (match && deleted.get(scope, match[1])) unlinkSync(join(directory, name));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('工具报告待下次清理');
  }
}
