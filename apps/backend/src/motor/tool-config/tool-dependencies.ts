import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, spawnSync } from 'node:child_process';
import type { ToolDependencySpec, ToolDependencyCheckResult } from './tool-config.types';

const probes = new Map([
  ['jq', '--version'],
  ['node', '--version'],
  ['python3', '--version'],
  ['ffmpeg', '-version'],
  ['yt-dlp', '--version'],
]);
export function validateDependencies(list: ToolDependencySpec[] = []) {
  if (!Array.isArray(list)) throw Error('INVALID_DEPENDENCY');
  const ids = new Set<string>();
  for (const d of list) {
    if (
      !d ||
      Object.keys(d).some(
        (key) =>
          ![
            'id',
            'kind',
            'command',
            'versionArgs',
            'minVersion',
            'required',
            'description',
            'commands',
          ].includes(key),
      ) ||
      (d.description !== undefined && typeof d.description !== 'string') ||
      typeof d.id !== 'string' ||
      !d.id ||
      ids.has(d.id) ||
      d.kind !== 'binary' ||
      typeof d.command !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(d.command) ||
      d.command.includes('..') ||
      (d.required !== undefined && typeof d.required !== 'boolean') ||
      (d.versionArgs !== undefined &&
        (!Array.isArray(d.versionArgs) || !d.versionArgs.every((a) => typeof a === 'string'))) ||
      (d.minVersion !== undefined &&
        (typeof d.minVersion !== 'string' || !/^\d+(\.\d+)*$/.test(d.minVersion)))
    )
      throw Error('INVALID_DEPENDENCY');
    ids.add(d.id);
    if (d.commands !== undefined) {
      if (!d.commands || typeof d.commands !== 'object' || Array.isArray(d.commands))
        throw Error('INVALID_HINT');
      for (const [platform, hints] of Object.entries(d.commands)) {
        if (
          !['linux', 'darwin', 'win32'].includes(platform) ||
          !hints ||
          typeof hints !== 'object' ||
          Array.isArray(hints) ||
          Object.entries(hints).some(
            ([k, v]) => !['install', 'upgrade', 'uninstall'].includes(k) || typeof v !== 'string',
          )
        )
          throw Error('INVALID_HINT');
      }
    }
  }
}
function excludedRoot(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    // A restricted or absent root must not break probes in unrelated PATH entries.
    return path.resolve(dir);
  }
}

export function checkToolDependencies(
  list: ToolDependencySpec[] = [],
  excluded: string[] = [],
): ToolDependencyCheckResult[] {
  validateDependencies(list);
  return list.map((d) => checkOne(d, excluded, false));
}

export async function checkToolDependenciesAsync(list: ToolDependencySpec[] = [], excluded: string[] = []) {
  validateDependencies(list);
  const results: ToolDependencyCheckResult[] = [];
  for (const d of list) results.push(await checkOne(d, excluded, true));
  return results;
}

function checkOne(d: ToolDependencySpec, excluded: string[], asyncProbe: false): ToolDependencyCheckResult;
function checkOne(
  d: ToolDependencySpec,
  excluded: string[],
  asyncProbe: true,
): ToolDependencyCheckResult | Promise<ToolDependencyCheckResult>;
function checkOne(d: ToolDependencySpec, excluded: string[], asyncProbe: boolean) {
  const { id, command, minVersion, required = true } = d;
  let resolvedPath: string | undefined, detectedVersion: string | undefined;
  const result = (status: ToolDependencyCheckResult['status'], message: string = status): ToolDependencyCheckResult => ({
    status,
    message,
    id,
    command,
    required,
    minVersion,
    resolvedPath,
    detectedVersion,
    ok: status === 'ok',
    hintCommands: d.commands?.[process.platform],
  });
  try {
    for (const root of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!path.isAbsolute(root)) continue;
      const file = path.join(root, command + (process.platform === 'win32' ? '.exe' : ''));
      try {
        fs.accessSync(file, fs.constants.X_OK);
      } catch {
        continue;
      }
      const candidate = fs.realpathSync(file);
      const stat = fs.statSync(candidate);
      if (stat.isDirectory()) continue;
      resolvedPath = candidate;
      if (
        !stat.isFile() ||
        [os.tmpdir(), '/tmp', '/var/tmp', path.join(os.homedir(), '.ai_secretary/plugins'), ...excluded].some(
          (dir) =>
            file.startsWith(path.resolve(dir) + path.sep) ||
            candidate.startsWith(excludedRoot(dir) + path.sep),
        )
      )
        return result('rejected', '程序不在受信任的路径中或不是普通文件');
      break;
    }
    if (!resolvedPath) {
      const install = d.commands?.[process.platform]?.install;
      return result('missing', `未找到程序 ${command}，请手动安装${install ? '：' + install : ''}`);
    }
    if (d.versionArgs?.length !== 1 || probes.get(command) !== d.versionArgs[0])
      return result('unverified_probe', '版本探测参数未获信任');
    const options = {
      shell: false,
      timeout: 5000,
      maxBuffer: 8192,
      encoding: 'utf8',
      killSignal: 'SIGKILL',
    } as const;
    const parse = (stdout: string) => {
      detectedVersion = stdout.match(/\d+(?:\.\d+)+/)?.[0];
      if (!detectedVersion) return result('error', '无法从标准输出识别版本号');
      if (minVersion && belowMinimum(detectedVersion, minVersion)) return result('outdated', '版本低于要求的 ' + minVersion);
      return result('ok');
    };
    const failure = (code?: string | number | null, signal?: string | null, killed?: boolean) => {
      if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        return result('error', '版本探测输出超过 8192 字节');
      if (code === 'ETIMEDOUT' || killed)
        return result('error', '版本探测超过 5 秒，请稍后重新体检');
      if (signal) return result('error', '版本探测被信号终止：' + signal);
      return result('error', typeof code === 'number' ? '版本探测退出码：' + code : '版本探测启动失败：' + (code ?? '未知'));
    };
    if (asyncProbe)
      return promisify(execFile)(resolvedPath, d.versionArgs, options).then(
        ({ stdout }) => parse(stdout),
        (err) => failure(err.code, err.signal, err.killed),
      );
    const probe = spawnSync(resolvedPath, d.versionArgs, options);
    return probe.error || probe.status !== 0
      ? failure((probe.error as NodeJS.ErrnoException | undefined)?.code ?? probe.status, probe.signal)
      : parse(probe.stdout);
  } catch (e) {
    return result('error', String(e));
  }
}

function belowMinimum(actual: string, minimum: string) {
  const a = actual.split('.').map(BigInt),
    b = minimum.split('.').map(BigInt);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] ?? 0n) - (b[i] ?? 0n);
    if (delta !== 0n) return delta < 0n;
  }
  return false;
}

export function dependencyFailure(checks: ToolDependencyCheckResult[]) {
  const failed = checks.filter((check) => check.required && !check.ok);
  if (!failed.length) return;
  return failed.every((check) => check.status === 'missing') ? 'DEPENDENCY_MISSING' : 'DEPENDENCY_CHECK_FAILED';
}
