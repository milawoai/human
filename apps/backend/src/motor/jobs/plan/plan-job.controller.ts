import { StepFailure } from './plan-tools';
import { Body, Controller, Get, HttpCode, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { RuntimeService } from '../../../runtime/runtime.service';
import { JobsHostService } from '../core/jobs-host.service';
import { JobError } from '../jobs.errors';

@Controller('runtime/plan-jobs')
export class PlanJobController {
  constructor(private readonly runtime: RuntimeService, private readonly jobs: JobsHostService) {}

  @Post()
  @HttpCode(202)
  submit(@Req() request: Request, @Body() body: unknown) {
    this.authorize(request);
    return this.respond(() => this.jobs.submitPlan(body));
  }

  @Get('tools')
  tools(@Req() request: Request) {
    this.authorize(request);
    return this.respond(() => this.jobs.listPlanTools());
  }

  @Get(':id')
  status(@Req() request: Request, @Param('id') id: string) {
    this.authorize(request);
    return this.respond(() => this.jobs.planStatus(id));
  }

  @Get(':id/result')
  result(@Req() request: Request, @Param('id') id: string) {
    this.authorize(request);
    return this.respond(() => this.jobs.planResult(id));
  }

  private authorize(request: Request) {
    if (request.headers.origin || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
      || !this.runtime.authorize(request.headers['x-human-owner-token'])) throw new UnauthorizedException();
  }

  private respond<T>(operation: () => T) {
    try { return { success: true, data: operation() }; }
    catch (error) {
      if (!(error instanceof JobError || error instanceof StepFailure)) throw error;
      return { success: false, code: error.code, msg: error.message };
    }
  }
}
