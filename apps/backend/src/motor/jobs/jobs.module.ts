import { PlanTools } from './plan/plan-tools';
import { MotorResourcesModule } from '../resources/motor-resources.module';
import { Module } from '@nestjs/common';
import { NeuralModule } from '../../neural/neural.module';
import { JobsHostService } from './core/jobs-host.service';
import { JobEvents } from './neural/job-events';
import { RuntimeModule } from '../../runtime/runtime.module';
import { PlanJobController } from './plan/plan-job.controller';
import { JobQueueController } from './neural/job-queue.controller';
import { JobHandler } from './neural/job-handler';

@Module({ imports: [MotorResourcesModule, NeuralModule, RuntimeModule], controllers: [PlanJobController, JobQueueController], providers: [PlanTools, JobsHostService, JobEvents, JobHandler], exports: [JobsHostService, PlanTools] })
export class JobsModule {}
