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

  @Get(':id')
  detail(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => {
      const detail = this.config.describeRegistration(id);
      const instance = this.runner.getRegistry().get(id);
      return { ...detail, loaded: this.runner.getRegistry().loaded(id), status: instance?.status ?? 'unloaded' };
    });
  }

  @Get(':id/runtime')
  runtimeStatus(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => this.runner.runtimeStatus(id));
  }

  @Post(':id/runtime/acknowledge')
  @HttpCode(200)
  acknowledge(@Req() req: Request, @Param('id') id: string) {
    return this.ownerOperation(req, () => this.runner.getExecutor().invocations.processes.acknowledge(id,req.body?.confirm));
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
    return this.manage(req, id, 'enable');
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
      ].includes(reason)
        ? reason
        : 'TOOL_UPDATE_FAILED';
      return {
        success: false,
        code,
        msg: code === 'TOOL_INDEX_CORRUPTED' ? '工具索引损坏，请先检查配置'
          : code === 'TOOL_ALREADY_REGISTERED' ? '工具已登记'
          : code === 'INVALID_PACKAGE_REQUEST' ? '请指定工具包名称和来源'
          : code === 'PACKAGE_NOT_FOUND' ? '未找到工具包'
          : code === 'DEPENDENCY_CHECK_FAILED' ? '依赖体检未通过，请运行 doctor 查看原因'
          : code === 'DEPENDENCY_MISSING' ? '缺少运行依赖，请运行 doctor 查看安装提示'
          : code === 'TOOL_BUSY' ? '工具仍被占用，请稍后重试' : '工具状态更新失败',
      };
    }
  }
}
