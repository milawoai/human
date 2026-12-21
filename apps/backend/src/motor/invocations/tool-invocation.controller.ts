import { Controller, Get, HttpCode, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { isOwnerHttpRequest } from '../../runtime/owner-request';
import { RuntimeService } from '../../runtime/runtime.service';
import { ToolExecutor } from '../motor-tool-runner/core/tool-executor';

const errors: Record<string, string> = {
  INVALID_INPUT: '请检查工具参数',
  TOOL_UNAVAILABLE: '工具未启用或契约版本已变化',
  RESULT_UNAVAILABLE: '结果不可用或已过期',
  INVOCATION_NOT_ACTIVE: '调用已结束或不属于当前宿主',
  INVOCATION_NOT_FOUND: '调用不存在',
  USE_JOB_CANCEL: '请通过后台任务取消所属 Job',
  NOT_CANCELLABLE: '当前工具不支持单独取消',
  INVOCATION_STORAGE_BUSY: '调用账本暂时不可用',
};

@Controller('runtime/tool-invocations')
export class ToolInvocationController {
  constructor(
    private readonly runtime: RuntimeService,
    private readonly executor: ToolExecutor,
  ) {}

  private owner<T>(req: Request, action: () => T) {
    if (!isOwnerHttpRequest(req, this.runtime) || req.headers.origin !== undefined)
      throw new UnauthorizedException();
    try {
      return { success: true, data: action() };
    } catch (e) {
      const code =
        e instanceof Error && Object.hasOwn(errors, e.message) ? e.message : 'INVOCATION_STORAGE_BUSY';
      return { success: false, code, msg: errors[code] };
    }
  }

  @Get('tools')
  tools(@Req() req: Request) {
    return this.owner(req, () => this.executor.directCatalog());
  }

  @Post()
  @HttpCode(202)
  submit(@Req() req: Request) {
    return this.owner(req, () => this.executor.submitDirect(req.body));
  }

  @Get()
  list(@Req() req: Request) {
    return this.owner(req, () => this.executor.invocations.list());
  }

  @Get(':id')
  status(@Req() req: Request, @Param('id') id: string) {
    return this.owner(req, () => this.executor.invocations.get(id));
  }

  @Get(':id/result')
  result(@Req() req: Request, @Param('id') id: string) {
    return this.owner(req, () => this.executor.invocations.ownerResult(id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() req: Request, @Param('id') id: string) {
    return this.owner(req, () => this.executor.invocations.cancel(id));
  }
}
