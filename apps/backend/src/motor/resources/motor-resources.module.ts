import { Module } from '@nestjs/common';
import { MotorResourcePool } from './resource-pool.service';

@Module({ providers: [MotorResourcePool], exports: [MotorResourcePool] })
export class MotorResourcesModule {}
