import { ToolHandler } from '../src/motor/motor-tool-runner/neural/tool-handler';
import { ToolInvocationLedger } from '../src/motor/invocations/tool-invocation-ledger';
import type { DataSource } from 'typeorm';
import fs from 'node:fs';
import path from 'node:path';
import { ToolConfigService } from '../src/motor/tool-config/tool-config.service';
import { PluginResolver } from '../src/motor/motor-tool-runner/core/plugin-resolver';
import { ToolRegistry } from '../src/motor/motor-tool-runner/core/tool-registry';
import { ToolExecutor } from '../src/motor/motor-tool-runner/core/tool-executor';
import type { MotorGateway } from '../src/motor/motor-tool-runner/neural/motor-gateway';
import { MotorToolRunnerService } from '../src/motor/motor-tool-runner/motor-tool-runner.service';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';

export function pluginFixture(base: string, pool = new MotorResourcePool(), source?: DataSource) {
  const root = path.join(base, 'plugins/node_modules');
  const toolsDir = path.join(base, 'tools');
  const packageName = 'human-fixture-jq-items',
    id = 'jq-items';
  fs.cpSync(path.resolve(__dirname, '../test-fixtures/jq-items-tool'), path.join(root, packageName), {
    recursive: true,
  });
  const config = new ToolConfigService({ toolsDir, resolver: new PluginResolver([root]) });
  config.registerPackageTool({ packageName, toolId: id });
  const registry = new ToolRegistry();
  const gateway = {
    emit: async () => {},
    registerToolCapabilities() {},
    unregisterToolCapabilities() {},
  } as unknown as MotorGateway;
  const executor = new ToolExecutor(registry, gateway, pool, new ToolInvocationLedger(source));
  const motor = new MotorToolRunnerService(registry, executor, gateway, new ToolHandler(executor,registry), null!, null!, null!, config);
  const runs = () =>
    ((registry.get(id) as any)?.current?.runs ?? []) as {
      pid: number;
      signal: AbortSignal;
      closed: boolean;
      exitSignal: string;
    }[];
  return { config, registry, executor, motor, pool, id, runs, index: path.join(toolsDir, 'index.json') };
}
