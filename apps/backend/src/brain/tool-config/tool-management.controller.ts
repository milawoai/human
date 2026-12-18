import { Controller, HttpCode, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { MotorToolRunnerService } from '../../motor/motor-tool-runner/motor-tool-runner.service';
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
    if (!isOwnerHttpRequest(req, this.runtime) || req.headers.origin !== undefined)
      throw new UnauthorizedException();
    try {
      return { success: true, data: await this.config.manageTool(id, action, this.runner) };
    } catch (error) {
      const reason = error instanceof Error ? error.message.split(':')[0] : '';
      const code = [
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
        msg: code === 'DEPENDENCY_CHECK_FAILED' ? '依赖体检未通过，请运行 doctor 查看原因'
          : code === 'DEPENDENCY_MISSING' ? '缺少运行依赖，请运行 doctor 查看安装提示'
          : code === 'TOOL_BUSY' ? '工具仍被占用，请稍后重试' : '工具状态更新失败',
      };
    }
  }
}
