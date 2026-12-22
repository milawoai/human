import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function saveDownloadReport(database: string, scope: string, report: {
  invocationId: string; startedAt: number; finishedAt: number; elapsedMs: number;
  state: string; errorCode: string | null; detail?: string; filePath?: string; sizeBytes?: number;
}) {
  const directory = join(dirname(database), 'download-reports', scope);
  const file = join(directory, report.finishedAt + '-' + report.invocationId + '.json');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    const files = readdirSync(directory).filter(name => /^\d{13}-[0-9a-f-]{36}\.json$/.test(name)).sort();
    for (const old of files.slice(0, -100)) unlinkSync(join(directory, old));
  } catch {
    console.warn('下载报告清理失败');
  }
  return file;
}
