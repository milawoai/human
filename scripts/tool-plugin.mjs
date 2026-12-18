import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const backend = fileURLToPath(new URL('../apps/backend/', import.meta.url));
const require = createRequire(path.join(backend, 'package.json'));
require('ts-node').register({ project: path.join(backend, 'tsconfig.json'), transpileOnly: true });
require('tsconfig-paths').register({ baseUrl: backend, paths: { '@/*': ['src/*'] } });
const { ToolConfigService } = require('./src/brain/tool-config/tool-config.service');
const { PluginResolver } = require('./src/motor/motor-tool-runner/core/plugin-resolver');
const { preflight } = require('./src/brain/tool-config/tool-package-preflight');
require('@nestjs/common').Logger.overrideLogger(false);
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ['tool', 'origin', 'tools-dir', 'plugins-dir'].map((k) => [k, { type: 'string' }]),
    ),
  });
  const [action, target] = positionals;
  if (positionals.length !== 2) throw Error('Expected command and package or tool ID');
  const root = values['plugins-dir'];
  const service = new ToolConfigService({
    toolsDir: values['tools-dir'],
    resolver: new PluginResolver(
      root ? [path.basename(root) === 'node_modules' ? root : path.join(root, 'node_modules')] : undefined,
    ),
  });
  let result;
  switch (action) {
    case 'preflight':
      result = preflight(target, values.tool);
      break;
    case 'register':
      result = service.registerPackageTool({
        packageName: target,
        toolId: values.tool,
        origin: values.origin,
      });
      break;
    case 'doctor':
      result = service.checkDependencies(target);
      if (result.some((d) => d.required && !d.ok)) process.exitCode = 1;
      break;
    case 'enable':
    case 'disable':
      result = service.setToolEnabled(target, action === 'enable');
      break;
    case 'remove':
      result = service.unregisterTool(target);
      break;
    default:
      throw Error('Expected preflight, register, doctor, enable, disable or remove');
  }
  console.log(JSON.stringify(result, null, 2));
  if (!['preflight', 'doctor'].includes(action)) {
    const port = Number(process.env.PORT ?? 12002);
    const health = await fetch('http://127.0.0.1:' + port + '/runtime/health', {
      signal: AbortSignal.timeout(800),
      redirect: 'error',
    }).catch(() => null);
    console.error(
      health?.ok
        ? '检测到托管后端正在运行，请在配置页重启 Node 后端或重启桌面后生效'
        : '已写盘，下次启动生效。如后端正在运行，请重启。',
    );
  }
} catch (e) {
  const reasons = new Map([
    ['LIFECYCLE_SCRIPT', '禁止安装或构建生命周期脚本，请移除后重试。'],
    ['PATH_ESCAPE', '插件路径越界或包含符号链接，请检查入口及包内文件。'],
    ['INVALID_PACKAGE', '插件包名或入口无效，请检查 package.json 和构建产物。'],
    ['INVALID_CONFIG', '工具配置缺少必要字段或包含不允许的声明。'],
    ['SECRET_LITERAL', '包内疑似包含明文凭据，请移除后重试。'],
  ]);
  const reason = reasons.get(e.message);
  console.error(reason ? e.message + ' · ' + reason : e.message);
  process.exitCode = 1;
}
