/**
 * NeuralHttpController — HTTP 路由层
 *
 * 仅负责路由转发，业务逻辑在 NeuralHttpService 中。
 */
import { Body, Controller, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { MessageKind } from '../interfaces';
import { NeuralHttpService } from './neural-http.service';

@Controller('neural')
export class NeuralHttpController {
  constructor(private readonly service: NeuralHttpService) {}

  // ──────────────────────────────────────────────
  // 触发类
  // ──────────────────────────────────────────────

  @Post('trigger')
  trigger(
    @Req() req: Request,
    @Body()
    body: {
      kind: MessageKind;
      topic: string;
      payload?: any;
      source?: { actorId: string; runtime: string; system: string; module?: string };
      target?: { actorId: string; runtime: string; system: string; module?: string };
    },
  ) {
    return this.service.triggerFromHttp(body, req);
  }

  // ──────────────────────────────────────────────
  // 查询类
  // ──────────────────────────────────────────────

  @Post('actors/list')
  listActors(@Body() body?: { serviceInstanceId?: string; neuralInstanceId?: string }) {
    return this.service.listActors(body);
  }

  @Post('capabilities/list')
  listCapabilities(
    @Body() body?: { topic?: string; kind?: MessageKind; serviceInstanceId?: string; neuralInstanceId?: string },
  ) {
    return this.service.listCapabilities(body);
  }

  @Post('subscriptions/list')
  listSubscriptions() {
    return this.service.listSubscriptions();
  }

  // ──────────────────────────────────────────────
  // 管理类
  // ──────────────────────────────────────────────

  @Post('admin/cleanup')
  cleanupStaleActors(
    @Body() body?: { timeoutMs?: number },
  ) {
    return this.service.cleanupStaleActors(body?.timeoutMs);
  }

  @Post('admin/disconnect')
  disconnectActor(@Body() body: { actorId: string }) {
    return this.service.disconnectActor(body.actorId);
  }

  // ──────────────────────────────────────────────
  // 调试类
  // ──────────────────────────────────────────────

  @Post('debug/publish')
  debugPublish(
    @Body()
    body: {
      kind: MessageKind;
      topic: string;
      payload?: any;
    },
  ) {
    return this.service.debugPublish(body);
  }

  @Post('debug/status')
  debugStatus() {
    return this.service.debugStatus();
  }
}
