import { spawn } from 'node:child_process';

export class Failure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// Only expose a bounded error line, never the command, stack or full stderr.
function cliFailure(bin: string, code: number | null, stderr: string) {
  const reason = stderr.replace(/\x1b\[[0-9;]*m/g, '').split(/[\r\n]/)
    .reverse().find(line => /^ERROR:/i.test(line.trim()))?.trim()
    .replace(/\b(?:https?|socks\w*|ftp):\S+/gi, '[链接]')
    .replace(/(?:cookie|authorization|bearer|password|token|api[_-]?key|signature|proxy)\b.*/i, '[已隐藏]')
    .slice(0, 2048)
    .replace(/\S*[?=&@]\S*/g, '[已隐藏]')
    .replace(/[\x00-\x1f\x7f]/g, '').slice(0, 1024);
  return bin + '（' + (code === null ? '进程中断' : '退出码 ' + code) + '）' + (reason || '未返回错误详情');
}

export function runCli(
  bin: string,
  args: string[],
  signal: AbortSignal | undefined,
  install: string,
  stdoutLimit = 64 * 1024,
  stderrLimit = 64 * 1024,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const cancelled = () => new Failure('CANCELLED', '操作已取消');
  if (signal?.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    const errors: Buffer[] = [];
    const chunks: Buffer[] = [];
    let stdout = 0,
      stderr = 0;
    let failure: Failure | undefined;
    let escalation: NodeJS.Timeout | undefined;
    function stop(reason: Failure) {
      if (failure) return;
      failure = reason;
      child.kill('SIGTERM');
      escalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 2000);
    }
    const abort = () => stop(cancelled());
    const overflow = () => stop(new Failure('OUTPUT_TOO_LARGE', '工具输出超过限制'));
    const ioError = () => stop(new Failure('EXECUTION_ERROR', '工具管道异常'));
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (error: NodeJS.ErrnoException) => {
      failure ??=
        error.code === 'ENOENT'
          ? new Failure('DEPENDENCY_MISSING', '未找到 ' + bin + '，请手动安装：' + install)
          : new Failure('EXECUTION_ERROR', '工具进程异常');
    });
    child.stdout.on('error', ioError).on('data', (chunk: Buffer) => {
      stdout += chunk.length;
      if (stdout > stdoutLimit) overflow();
      else if (!failure) chunks.push(chunk);
    });
    child.stderr.on('error', ioError).on('data', (chunk: Buffer) => {
      stderr += chunk.length;
      if (stderr > stderrLimit) overflow();
      else if (!failure) errors.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(escalation);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Failure('EXECUTION_ERROR', cliFailure(bin, code, Buffer.concat(errors).toString('utf8'))));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.on('error', ioError).end();
  });
}
