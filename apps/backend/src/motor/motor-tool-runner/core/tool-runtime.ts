import type { ToolInstance, ToolDescriptor, ToolResult, ToolStatus } from './tool-descriptor';
import type { ToolContext } from './tool-context';
import type { MotorResourcePool } from '../../resources/resource-pool.service';

/** Stable directory entry. One asynchronous loader and one idle clock per registration. */
export class ToolRuntime implements ToolInstance {
  get ownership() {
    return this.current?.ownership;
  }
  status: ToolStatus = 'unloaded';
  current?: ToolInstance;
  onLoaded?: () => void;
  onReleasing?: () => void;
  private loading?: Promise<ToolInstance>;
  private stopping?: Promise<void>;
  private users = 0;
  private retired = false;
  private timer?: NodeJS.Timeout;
  private readonly keys: Set<string>;
  private unsubscribe?: () => void;

  constructor(
    readonly descriptor: ToolDescriptor,
    private factory: () => Promise<ToolInstance>,
    private pool: MotorResourcePool,
    readonly resident = false,
  ) {
    this.keys = new Set([
      'instance:' + descriptor.id,
      ...descriptor.capabilities.flatMap((cap) => cap.resources?.map((resource) => resource.key) ?? []),
    ]);
  }

  busy() {
    return !!(
      this.users ||
      this.loading ||
      this.stopping ||
      [...this.keys].some((key) => {
        const state = this.pool.inspect(key);
        return state.activeCount || state.drainingCount || state.interactiveWaitingCount || state.fenced;
      })
    );
  }

  private disarm() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private idle() {
    if (this.resident || !this.current || this.retired || this.status === 'error' || this.busy()) {
      this.disarm();
      return;
    }
    if (this.timer) return;
    const timer = setTimeout(() => {
      if (this.timer !== timer) return;
      this.timer = undefined;
      if (!this.busy())
        void this.release().catch(() => {
          this.status = 'error';
        });
    }, this.descriptor.idleTtlMs ?? 300000);
    this.timer = timer;
    timer.unref();
  }

  private async dispose(instance: ToolInstance) {
    if (instance.ownership === 'attached') await instance.disconnect?.();
    else await instance.destroy?.();
  }

  private load() {
    if (this.loading) return this.loading;
    this.status = 'loading';
    this.loading = Promise.resolve()
      .then(this.factory)
      .then(async (tool) => {
        try {
          if (tool.descriptor.id !== this.descriptor.id || this.retired) throw Error('TOOL_STOPPED');
          await tool.initialize?.();
          if (this.retired) throw Error('TOOL_STOPPED');
          tool.status = 'ready';
          this.current = tool;
          this.status = 'ready';
          this.onLoaded?.();
          this.unsubscribe = this.pool.onChanged(({ key }) => {
            if (this.keys.has(key)) this.idle();
          });
          return tool;
        } catch (error) {
          await this.dispose(tool);
          throw error;
        }
      })
      .finally(() => {
        this.loading = undefined;
        if (!this.current && !this.retired) this.status = 'unloaded';
      });
    return this.loading;
  }

  pin() {
    this.disarm();
    this.users++;
    return () => {
      this.users--;
      this.idle();
    };
  }

  async prepare() {
    if (this.stopping) await this.stopping;
    if (this.retired || this.status === 'error' || this.status === 'stopped') throw Error('TOOL_STOPPED');
    return this.current ?? this.load();
  }

  async use<T>(action: (tool: ToolInstance) => Promise<T>): Promise<T> {
    this.disarm();
    this.users++;
    try {
      if (this.retired || this.status === 'error' || this.status === 'stopped') throw Error('TOOL_STOPPED');
      if (this.stopping) await this.stopping;
      return await action(this.current ?? (await this.prepare()));
    } finally {
      this.users--;
      this.idle();
    }
  }

  execute(capability: string, params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    return this.use(async (instance) => {
      context.signal?.throwIfAborted();
      const code = instance.validate?.(capability, params);
      if (code) return { success: false, error: { code, message: '工具参数校验失败' } };
      return instance.execute(capability, params, context);
    });
  }

  private release(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.disarm();
    const instance = this.current;
    if (!instance) return Promise.resolve();
    this.unsubscribe?.();
    this.onReleasing?.();
    this.status = 'releasing';
    this.stopping = Promise.resolve()
      .then(async () => {
        await this.dispose(instance);
        this.current = undefined;
        this.status = this.retired ? 'stopped' : 'unloaded';
      })
      .catch((error) => {
        this.status = 'error';
        throw error;
      })
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }

  async pause() {
    if (this.current && this.busy()) throw Error('TOOL_BUSY');
    this.retired = true;
    await this.release();
    this.status = 'stopped';
  }

  resume() {
    if (this.stopping) throw Error('TOOL_BUSY');
    this.retired = false;
    this.status = this.current ? 'ready' : 'unloaded';
  }

  async destroy() {
    if (this.users || this.loading) throw Error('TOOL_BUSY');
    this.retired = true;
    await this.release();
    this.status = 'stopped';
  }
}
