import { Failure, runCli } from './cli';
export function create() {
  return {
    providerId: 'example-cli',
    createInstance(descriptor: unknown) {
      return {
        descriptor,
        status: 'idle',
        async execute(capability: string, _params: unknown, context: { signal?: AbortSignal }) {
          try {
            if (capability !== 'version.read') throw new Failure('INVALID_INPUT', '不支持的操作');
            const version = (
              await runCli(
                'jq',
                ['--version'],
                context.signal,
                process.platform === 'darwin' ? 'brew install jq' : '请按系统说明安装 jq',
              )
            ).trim();
            if (!/^jq-[0-9][\w.-]{0,99}$/.test(version)) throw new Failure('INVALID_OUTPUT', '版本格式异常');
            return { success: true, data: { version } };
          } catch (e) {
            const error = e instanceof Failure ? e : new Failure('EXECUTION_ERROR', '工具执行失败');
            return { success: false, error: { code: error.code, message: error.message } };
          }
        },
      };
    },
  };
}
