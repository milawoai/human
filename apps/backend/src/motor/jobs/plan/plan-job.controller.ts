import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { RuntimeService } from '../../../runtime/runtime.service';
import { authorizeOwnerRequest, respondJobOperation } from '../core/http-owner';
import { JobsHostService } from '../core/jobs-host.service';

@Controller('runtime/plan-jobs')
export class PlanJobController {
  constructor(private readonly runtime: RuntimeService, private readonly jobs: JobsHostService) {}

  @Post()
  @HttpCode(202)
  submit(@Req() request: Request, @Body() body: unknown) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.submitPlan(body));
  }

  @Get('tools')
  tools(@Req() request: Request) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.listPlanTools());
  }

  @Get(':id')
  status(@Req() request: Request, @Param('id') id: string) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.planStatus(id));
  }

  @Get(':id/result')
  result(@Req() request: Request, @Param('id') id: string) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.planResult(id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() request: Request, @Param('id') id: string) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.cancelPlan(id));
  }
}
