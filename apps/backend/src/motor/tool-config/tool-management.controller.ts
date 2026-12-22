import { Controller, Get, HttpCode, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { MotorToolRunnerService } from '../motor-tool-runner/motor-tool-runner.service';
import { RuntimeService } from '../../runtime/runtime.service';
import { isOwnerHttpRequest } from '../../runtime/owner-request';
import { ToolConfigService } from './tool-config.service';

@Controller('runtime/tools')
export class ToolManagementController {
  constructor(
    private readonly runtime: RuntimeService,
    private readonly config: ToolConfigService,
    private readonly runner: MotorToolRunnerService,
  ) {}

  @Get()
  list(@Req() req: Request) {
    return this.ownerOperation(req, () => {
      const registry = this.runner.getRegistry();
      return this.config.loadIndexStrict().tools.map(({ id, name, enabled }) => {
        const instance = registry.get(id);
        return { id, name, enabled, loaded: registry.loaded(id), status: instance?.status ?? 'unloaded' };
      });
    });
  }

  @Get('runtimes/active')
  activeRuntimes(@Req() req: Request) {
    return this.ownerOperation(req, () => this.runner.activeRuntimes());
  }

  @Get(':id')
  detail(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => {
      const detail = this.config.describeRegistration(id, this.runner);
      const instance = this.runner.getRegistry().get(id);
      return { ...detail, loaded: this.runner.getRegistry().loaded(id), status: instance?.status ?? 'unloaded' };
    });
  }

  @Get(':id/runtime')
  runtimeStatus(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => this.runner.runtimeStatus(id));
  }

  @Post(':id/runtime/start')
  @HttpCode(200)
  runtimeStart(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, async () => {
      const result = await this.runner.startRuntime(id, req.body?.force === true);
      if (!result.success) throw Error(result.error?.code ?? 'TOOL_UPDATE_FAILED');
      return result.data;
    });
  }

  @Post(':id/runtime/stop')
  @HttpCode(200)
  async runtimeStop(@Req() req: Request, @Param('id') id: string) {
    if (!isOwnerHttpRequest(req, this.runtime) || req.headers.origin !== undefined)
      throw new UnauthorizedException();
    const mode = req.body?.mode;
    if (mode !== undefined && mode !== 'drain' && mode !== 'cancel')
      return { success: false, code: 'INVALID_PACKAGE_REQUEST', msg: '停止方式无效' };
    return this.ownerOperation(req, async () => {
      const result = await this.runner.stopRuntime(id, mode, req.body?.confirm === true);
      if (!result.success) {
        const err = Object.assign(Error(result.error?.code ?? 'TOOL_UPDATE_FAILED'), {
          payload: result.data,
          customMsg: result.error?.message,
        });
        throw err;
      }
      return result.data;
    });
  }

  @Post(':id/runtime/acknowledge')
  @HttpCode(200)
  acknowledge(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => this.runner.getExecutor().invocations.processes.acknowledge(id,req.body?.confirm));
  }

  @Post('development/preview')
  @HttpCode(200)
  preview(@Req() req: Request) {
    return this.ownerOperation(req, () => this.config.previewDevelopment(req.body?.root));
  }

  @Post('development/register')
  @HttpCode(200)
  development(@Req() req: Request) {
    return this.ownerOperation(req, () =>
      this.config.registerDevelopment(req.body?.token, req.body?.replace === true, this.runner));
  }

  @Post(':id/development/:operation')
  @HttpCode(200)
  change(@Req() req: Request, @Param('id') id: string, @Param('operation') op: string) {
    return this.ownerOperation(req, () => {
      if (req.body?.confirm !== true || !['reload', 'revoke'].includes(op)) throw Error('INVALID_INPUT');
      return this.config.changeDevelopment(id, op === 'revoke', this.runner);
    });
  }

  @Post(':id/register')
  @HttpCode(200)
  register(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => {
      const body = req.body;
      if (!body || typeof body.packageName !== 'string' ||
          !['installed', 'bundled'].includes(body.origin) ||
          Object.keys(body).some(key => key !== 'origin' && key !== 'packageName')) {
        throw Error('INVALID_PACKAGE_REQUEST');
      }
      const { name, enabled } = this.config.registerPackageTool({
        toolId: id, packageName: body.packageName, origin: body.origin,
      });
      return { id, name, enabled };
    });
  }

  @Post(':id/doctor')
  @HttpCode(200)
  doctor(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => this.config.checkDependenciesAsync(id));
  }

  @Post(':id/enable')
  @HttpCode(200)
  enable(@Req() req: Request, @Param('id') id: string) {
    const body = req.body;
    return this.ownerOperation(req, () => this.config.manageTool(id, 'enable', this.runner,
      body && Object.keys(body).length ? body : undefined));
  }

  @Post(':id/disable')
  @HttpCode(200)
  disable(@Req() req: Request, @Param('id') id: string) {
    return this.manage(req, id, 'disable');
  }

  @Post(':id/remove')
  @HttpCode(200)
  remove(@Req() req: Request, @Param('id') id: string) {
    return this.manage(req, id, 'remove');
  }

  private async manage(req: Request, id: string, action: 'enable' | 'disable' | 'remove') {
    return this.ownerOperation(req, () => this.config.manageTool(id, action, this.runner));
  }

  private async ownerOperation<T>(req: Request, run: () => T) {
    if (!isOwnerHttpRequest(req, this.runtime) || req.headers.origin !== undefined)
      throw new UnauthorizedException();
    try {
      return { success: true, data: await run() };
    } catch (error) {
      const reason = error instanceof Error ? error.message.split(':')[0] : '';
      const code = [
        'DEVELOPMENT_RESTART_REQUIRED', 'PATH_ESCAPE', 'INVALID_CONTRACT', 'INVALID_PACKAGE', 'INVALID_ORIGIN',
        'INVALID_INPUT',
        'INVALID_PACKAGE_REQUEST',
        'TOOL_ALREADY_REGISTERED',
        'PACKAGE_NOT_FOUND',
        'INVALID_CONFIG',
        'TOOL_BUSY',
        'INVALID_TOOL_ID',
        'TOOL_NOT_FOUND',
        'CORE_TOOL_PROTECTED',
        'DEPENDENCY_MISSING',
        'DEPENDENCY_CHECK_FAILED',
        'TOOL_CONFIG_CHANGED',
        'TOOL_INDEX_CORRUPTED',
        'TOOL_INDEX_LOCKED',
        'TOOL_UNAVAILABLE',
        'TOOL_RESTORE_FAILED',
        'ATTACHED_ONLY',
      ].includes(reason)
        ? reason
        : 'TOOL_UPDATE_FAILED';
      const extra = (error as { payload?: unknown; customMsg?: string } | undefined);
      return {
        success: false,
        code,
        ...(extra?.payload !== undefined ? { data: extra.payload } : {}),
        msg: extra?.customMsg ? extra.customMsg
          : code === 'TOOL_INDEX_CORRUPTED' ? '工具索引损坏，请先检查配置'
          : code === 'TOOL_ALREADY_REGISTERED' ? '工具已登记'
          : code === 'INVALID_PACKAGE_REQUEST' ? '请指定工具包名称和来源'
          : code === 'PACKAGE_NOT_FOUND' ? '未找到工具包'
          : code === 'DEPENDENCY_CHECK_FAILED' ? '依赖体检未通过，请运行 doctor 查看原因'
          : code === 'DEPENDENCY_MISSING' ? '缺少运行依赖，请运行 doctor 查看安装提示'
          : code === 'CORE_TOOL_PROTECTED' ? '核心内置工具受保护，不可移除'
          : code === 'ATTACHED_ONLY' ? '外部附着服务不支持强制重启，仅可断开连接'
          : code === 'TOOL_CONFIG_CHANGED' ? '目录、入口或声明变化，或确认已过期，请重新预览授权'
          : code === 'DEVELOPMENT_RESTART_REQUIRED' ? '旧代码仍在缓存，请先重载开发包'
          : code === 'PATH_ESCAPE' ? '插件内部路径越界，请检查入口文件、配置及包内软链接'
          : code === 'TOOL_BUSY' ? '工具仍被占用，请稍后重试' : '工具状态更新失败',
      };
    }
  }
}
