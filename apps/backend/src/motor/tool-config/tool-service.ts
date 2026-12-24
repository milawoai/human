import type { ToolConfig } from './tool-config.types';
import type { ResourceRequirement } from '../resources/resource.types';

export interface ServiceSpec {
  onDemand: boolean;
  keepOpen: boolean;
  allowPromotion: boolean;
  dependency: string;
  entry: string;
  cwd: string;
  args: readonly string[];
  shutdown: 'term' | 'adapter';
  forbidForce: boolean;
}

export interface ServiceCapability {
  onDemand: boolean;
  isolated?: boolean;
  cancellable: boolean;
}

export interface ServiceContext {
  readonly origin: `http://127.0.0.1:${number}`;
  readonly signal: AbortSignal;
  remainingMs(): number;
}

export interface ServiceAdapter {
  initialized(signal: AbortSignal): Promise<boolean>;
  ready(context: ServiceContext): Promise<boolean>;
  shutdown?(context: ServiceContext): Promise<void>;
}

function relative(value: unknown) {
  return (
    typeof value === 'string' &&
    !/[\\:\x00-\x1f]/.test(value) &&
    value.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

// Static preflight only. The host must also check real paths before launching.
export function validateService(config: ToolConfig) {
  const spec = config.service;
  const invalid = () => {
    throw Error('INVALID_SERVICE');
  };
  if (spec === undefined) {
    if (config.capabilities.some((cap) => cap.service !== undefined)) invalid();
    return;
  }
  if (
    !spec ||
    config.type !== 'builtin' ||
    config.lifecycle ||
    Object.keys(spec).some(
      (key) =>
        ![
          'onDemand',
          'keepOpen',
          'allowPromotion',
          'dependency',
          'entry',
          'cwd',
          'args',
          'shutdown',
          'forbidForce',
        ].includes(key),
    ) ||
    [spec.onDemand, spec.keepOpen, spec.allowPromotion, spec.forbidForce].some(
      (v) => typeof v !== 'boolean',
    ) ||
    (!spec.onDemand && !spec.keepOpen) ||
    (spec.allowPromotion && !(spec.onDemand && spec.keepOpen)) ||
    typeof spec.dependency !== 'string' ||
    !config.dependencies?.some((dep) => dep.id === spec.dependency && dep.required !== false) ||
    !relative(spec.entry) ||
    (spec.cwd !== '.' && !relative(spec.cwd)) ||
    !Array.isArray(spec.args) ||
    spec.args.some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
    !['term', 'adapter'].includes(spec.shutdown)
  )
    invalid();
  for (const { service: cap } of config.capabilities) {
    if (cap === undefined) continue;
    if (
      !cap ||
      typeof cap.onDemand !== 'boolean' ||
      typeof cap.cancellable !== 'boolean' ||
      (cap.isolated !== undefined && typeof cap.isolated !== 'boolean') ||
      (cap.onDemand ? !spec.onDemand : !spec.keepOpen)
    )
      invalid();
  }
  if (spec.onDemand && !config.capabilities.some((cap) => cap.service?.onDemand)) invalid();
}

export function serviceResources(
  config: Pick<ToolConfig, 'id' | 'service'>,
  resources?: readonly ResourceRequirement[],
) {
  if (!config.service) return resources;
  const key = 'instance:' + config.id;
  return [...(resources ?? []).filter((resource) => resource.key !== key), { key }];
}
