import { isAbsolute } from 'node:path';
import { download } from './download';
import { Failure, runCli } from './cli';
import { inspectRedirects, publicResultUrl, validate } from './network';

const hints: Record<string, string> = {
  darwin: 'brew install yt-dlp',
  linux: 'apt install yt-dlp',
  win32: 'scoop install yt-dlp',
};
const text = (v: unknown, max: number) =>
  typeof v === 'string' ? Array.from(v.trim()).slice(0, max).join('') : '';
function validateInput(capability: string, params: Record<string, unknown>) {
  if (capability === 'video.download') {
    if (Object.keys(params).some(k => !['url','outputDir'].includes(k)) ||
        typeof params.outputDir !== 'string' || !isAbsolute(params.outputDir))
      throw new Failure('INVALID_DOWNLOAD_DIR', '请选择已有的下载目录');
    return validate(params.url);
  }
  if (capability !== 'video.info' || Object.keys(params).some((k) => k !== 'url'))
    throw new Failure('INVALID_INPUT', '仅支持单个视频链接');
  return validate(params.url);
}
async function extract(url: URL, signal: AbortSignal, outputDir?: string) {
  const proxy = await inspectRedirects(url, signal);
  const install = hints[process.platform] ?? '请参考 yt-dlp 官方安装说明';
  const env = proxy ? { ...process.env, https_proxy: proxy, HTTPS_PROXY: proxy, no_proxy: '', NO_PROXY: '' } : process.env;
  if (outputDir) return download(url, outputDir, signal, install, env);
  const raw = await runCli(
    'yt-dlp',
    [
      '--ignore-config',
      '--no-playlist',
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      '--',
      url.href,
    ],
    signal,
    install,
    2 * 1024 * 1024,
    64 * 1024,
    env,
  );
  let info;
  try {
    info = JSON.parse(raw);
  } catch {
    throw new Failure('INVALID_OUTPUT', '上游未返回有效 JSON');
  }
  const title = text(info?.title, 500);
  if (!title || info._type === 'playlist' || info._type === 'multi_video')
    throw new Failure('UPSTREAM_METADATA_INCOMPLETE', '缺少单个视频的有效标题');
  const uploader =
    [info.uploader, info.channel, info.creator, info.extractor_key].map((v) => text(v, 200)).find(Boolean) ??
    '未知作者';
  const duration = Number.isFinite(info.duration) && info.duration >= 0 ? Math.round(info.duration) : 0;
  const webpageUrl = await publicResultUrl(info.webpage_url, url, signal);
  const data = { title, uploader, duration, webpageUrl };
  if (Buffer.byteLength(JSON.stringify(data)) >= 65536) throw new Failure('OUTPUT_TOO_LARGE', '结果超过限制');
  return data;
}

export function create() {
  return {
    providerId: 'yt-dlp',
    createInstance(descriptor: unknown) {
      return {
        descriptor,
        status: 'idle',
        validate(capability: string, params: Record<string, unknown>) {
          try {
            validateInput(capability, params);
          } catch (e) {
            return e instanceof Failure ? e.code : 'INVALID_INPUT';
          }
        },
        async execute(
          capability: string,
          params: Record<string, unknown>,
          context: { signal?: AbortSignal },
        ) {
          const downloading = capability === 'video.download';
          const timer = AbortSignal.timeout(downloading ? 1800000 : 30000);
          const signal = context.signal ? AbortSignal.any([context.signal, timer]) : timer;
          try {
            const data = await extract(validateInput(capability, params), signal, downloading ? params.outputDir as string : undefined);
            signal.throwIfAborted();
            return { success: true, data };
          } catch (e) {
            const error = context.signal?.aborted
              ? new Failure('CANCELLED', '操作已取消')
              : timer.aborted
                ? new Failure('TOOL_TIMEOUT', '操作超时')
                : e instanceof Failure
                  ? e
                  : new Failure('EXECUTION_ERROR', '提取失败');
            return { success: false, error: { code: error.code, message: error.message } };
          }
        },
      };
    },
  };
}
