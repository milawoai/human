import { PlanTools } from './plan/plan-tools';
import { Module } from '@nestjs/common';
import { NeuralModule } from '../../neural/neural.module';
import { JobsHostService } from './core/jobs-host.service';
import { JobEvents } from './neural/job-events';
import { RuntimeModule } from '../../runtime/runtime.module';
import { PlanJobController } from './plan/plan-job.controller';
import { JobHandler } from './neural/job-handler';

@Module({ imports: [NeuralModule, RuntimeModule], controllers: [PlanJobController], providers: [PlanTools, JobsHostService, JobEvents, JobHandler], exports: [JobsHostService, PlanTools] })
export class JobsModule {}
