import { ModuleRef } from '@nestjs/core';
import { JobsHostService } from '../jobs/core/jobs-host.service';
import { JobError } from '../jobs/jobs.errors';
import { Controller, Get, HttpCode, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { isOwnerHttpRequest } from '../../runtime/owner-request';
import { RuntimeService } from '../../runtime/runtime.service';
import { ToolExecutor } from '../motor-tool-runner/core/tool-executor';

const errors: Record<string, string> = {
  PERMISSION_DENIED: '没有此能力的使用权限',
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
    private readonly modules: ModuleRef,
    private readonly runtime: RuntimeService,
    private readonly executor: ToolExecutor,
  ) {}

  private owner<T>(req: Request, action: () => T) {
    if (!isOwnerHttpRequest(req, this.runtime) || req.headers.origin !== undefined)
      throw new UnauthorizedException();
    try {
      return { success: true, data: action() };
    } catch (e) {
      if (e instanceof JobError) return { success: false, code: e.code, msg: e.message };
      const code =
        e instanceof Error && Object.hasOwn(errors, e.message) ? e.message : 'INVOCATION_STORAGE_BUSY';
      return { success: false, code, msg: errors[code] };
    }
  }

  @Get('grants')
  grants(@Req() req: Request) {
    return this.owner(req, () => this.executor.grants());
  }

  @Post('grants')
  @HttpCode(200)
  grant(@Req() req: Request) {
    return this.owner(req, () => this.executor.updateGrant(req.body));
  }

  @Get('approvals')
  approvals(@Req() req: Request) {
    return this.owner(req, () => this.executor.invocations.policy.approvals());
  }

  @Post('approvals/:id')
  @HttpCode(200)
  approve(@Req() req: Request, @Param('id') id: string) {
    return this.owner(req, () => this.executor.invocations.policy.decide(id, req.body?.allow));
  }

  @Post(':id/resume')
  @HttpCode(200)
  resume(@Req() req: Request, @Param('id') id: string) {
    return this.owner(req, () => this.executor.invocations.policy.resume(id));
  }

  @Get('tools')
  tools(@Req() req: Request) {
    return this.owner(req, () => this.executor.directCatalog());
  }

  @Post()
  @HttpCode(202)
  submit(@Req() req: Request) {
    return this.owner(req, () => this.executor.submitDirect(req.body, this.modules.get(JobsHostService, { strict: false })));
  }

  @Get()
  list(@Req() req: Request) {
    return this.owner(req, () => this.executor.invocations.list());
  }

  @Get('jobs/:jobId')
  jobReports(@Req() req: Request, @Param('jobId') jobId: string) {
    return this.owner(req, () => this.executor.invocations.ownerJobReports(jobId));
  }

  @Get(':id')
  status(@Req() req: Request, @Param('id') id: string) {
    return this.owner(req, () => this.executor.invocations.ownerDetail(id));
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
