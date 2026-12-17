import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { RuntimeService } from '../../../runtime/runtime.service';
import { authorizeOwnerRequest, respondJobOperation } from '../core/http-owner';
import { JobsHostService } from '../core/jobs-host.service';
import { JobError } from '../jobs.errors';

function parseRecentLimit(raw: unknown): number {
  if (raw === undefined) return 50;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new JobError('JOB_INVALID_INPUT', 'Invalid queue history limit');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 200) {
    throw new JobError('JOB_INVALID_INPUT', 'Invalid queue history limit');
  }
  return value;
}

@Controller('runtime/jobs')
export class JobQueueController {
  constructor(private readonly runtime: RuntimeService, private readonly jobs: JobsHostService) {}

  @Get('queue')
  queue(@Req() request: Request, @Query('recent') recent?: unknown) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.queue(parseRecentLimit(recent)));
  }

  @Post('history/usage')
  @HttpCode(200)
  async usage(@Req() request: Request) {
    authorizeOwnerRequest(request, this.runtime);
    try { return { success: true, data: await this.jobs.historyUsage() }; }
    catch (error) {
      if (error instanceof JobError) return {success:false,code:error.code,msg:error.message};
      throw error;
    }
  }

  @Post('history/policy-preview')
  @HttpCode(200)
  previewPolicy(@Req() request: Request, @Body() body: unknown) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.previewRetention(body));
  }

  @Post('history/policy-save')
  @HttpCode(200)
  savePolicy(@Req() request: Request, @Body() body: unknown) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.saveRetention(body));
  }

  @Post('history/list')
  @HttpCode(200)
  list(@Req() request: Request, @Body() body: unknown) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.listHistory(body));
  }

  @Post('history/preview')
  @HttpCode(200)
  preview(@Req() request: Request, @Body() body: unknown) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.previewHistory(body));
  }

  @Post('history/confirm')
  @HttpCode(200)
  confirm(@Req() request: Request, @Body() body: unknown) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.confirmHistory(body));
  }

  @Post(':id/clear-fence')
  @HttpCode(200)
  clearFence(@Req() request: Request, @Param('id') id: string) {
    authorizeOwnerRequest(request, this.runtime);
    return respondJobOperation(() => this.jobs.clearFence(id));
  }
}
