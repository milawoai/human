import { UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { isOwnerHttpRequest } from '../../../runtime/owner-request';
import type { RuntimeService } from '../../../runtime/runtime.service';
import { JobError } from '../jobs.errors';
import { StepFailure } from '../plan/plan-tools';

export function authorizeOwnerRequest(request: Request, runtime: RuntimeService): void {
  if (!isOwnerHttpRequest(request, runtime)) {
    throw new UnauthorizedException();
  }
}

export function respondJobOperation<T>(operation: () => T) {
  try {
    return { success: true, data: operation() };
  } catch (error) {
    if (!(error instanceof JobError || error instanceof StepFailure)) throw error;
    return { success: false, code: error.code, msg: error.message };
  }
}
