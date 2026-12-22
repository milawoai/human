import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { Failure, runCli } from './cli';

// Only expose a bounded error line, never the command, stack or full stderr.
function downloadFailure(code: number | null, stderr: string) {
  const reason = stderr.replace(/\x1b\[[0-9;]*m/g, '').split(/[\r\n]/)
    .reverse().find(line => /^ERROR:/i.test(line.trim()))?.trim()
    .replace(/\b(?:https?|socks\w*|ftp):\S+/gi, '[链接]')
    .replace(/(?:cookie|authorization|bearer|password|token|api[_-]?key|signature|proxy)\b.*/i, '[已隐藏]')
    .slice(0, 2048)
    .replace(/\S*[?=&@]\S*/g, '[已隐藏]')
    .replace(/[\x00-\x1f\x7f]/g, '').slice(0, 1024);
  return 'yt-dlp（' + (code === null ? '进程中断' : '退出码 ' + code) + '）' + (reason || '未返回错误详情');
}

// No user-supplied filename templates, postprocessing commands or playlist expansion.
export async function download(url: URL, outputDir: string, signal: AbortSignal, install: string, env: NodeJS.ProcessEnv) {
  const directory = await realpath(outputDir).catch(() => '');
  if (!directory || !(await lstat(directory)).isDirectory())
    throw new Failure('INVALID_DOWNLOAD_DIR', '请选择已有的下载目录');
  signal.throwIfAborted();
  const temp = await mkdtemp(path.join(directory, '.human-video-')).catch(() => {
    throw new Failure('INVALID_DOWNLOAD_DIR', '无法写入下载目录');
  });
  try {
    const raw = await runCli('yt-dlp', [
      '--ignore-config', '--no-playlist', '--playlist-items', '1', '--no-simulate',
      '--no-progress', '--no-warnings', '--no-overwrites', '--no-cache-dir',
      '--fixup', 'never', '--match-filter', '!is_live',
      '--format', 'best[ext=mp4]/best[ext=webm]/best',
      '--paths', temp, '--output', 'video.%(ext)s',
      '--print', 'after_move:%(filepath)j', '--', url.href,
    ], signal, install, 65536, 65536, env, downloadFailure);
    signal.throwIfAborted();
    let file: unknown;
    try { file = JSON.parse(raw); } catch { throw new Failure('INVALID_OUTPUT', '下载未返回有效路径'); }
    if (typeof file !== 'string' || path.dirname(file) !== temp ||
        !/^video\.(mp4|webm|mov|mkv|m4v|flv|avi|ts)$/i.test(path.basename(file)))
      throw new Failure('INVALID_OUTPUT', '下载文件路径或格式无效');
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile() || !stat.size || await realpath(file) !== file || await realpath(outputDir) !== directory)
      throw new Failure('INVALID_OUTPUT', '下载文件不存在或目录发生变化');
    const filePath = path.join(directory, 'video-' + randomUUID() + path.extname(file));
    signal.throwIfAborted();
    await copyFile(file, filePath, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    return { filePath, sizeBytes: stat.size };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
