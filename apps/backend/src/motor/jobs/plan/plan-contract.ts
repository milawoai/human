import { createHash } from 'node:crypto';
import { JobError } from '../jobs.errors';

export type PlanValue = null | boolean | number | string | PlanValue[] | { [key: string]: PlanValue };
type OutputReference = { stepId: string; key: string };
export type InputBinding =
  | { literal: PlanValue }
  | { stepOutput: OutputReference }
  | { template: Array<string | OutputReference> };

export interface PlanStep {
  id: string;
  toolId: string;
  version: string;
  inputs: Record<string, InputBinding>;
}

interface RequestHeader {
  schemaVersion: 1;
  idempotencyKey: string;
}

export type PlanRequest = RequestHeader & (
  | { steps: PlanStep[] }
  | { templateRef: { id: string; version?: string; inputs: Record<string, PlanValue> } }
);

function invalid(message: string): never { throw new JobError('JOB_INVALID_INPUT', message); }
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);

function jsonValue(value: unknown, depth = 0): value is PlanValue {
  if (depth > 32) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return Array.from(value).every(item => jsonValue(item, depth + 1));
  return record(value) && Object.values(value).every(item => jsonValue(item, depth + 1));
}

function outputReference(value: unknown, earlier: Set<string>): value is OutputReference {
  return record(value) && Object.keys(value).length === 2
    && identifier(value.stepId) && earlier.has(value.stepId) && identifier(value.key);
}

export function parsePlanRequest(value: unknown): PlanRequest {
  if (!record(value) || !jsonValue(value) || Object.keys(value).length !== 3
    || value.schemaVersion !== 1 || !identifier(value.idempotencyKey)) {
    return invalid('Expected a v1 Job plan with an idempotency key');
  }
  if (Buffer.byteLength(JSON.stringify(value)) > 256 * 1024) invalid('Job plan exceeds the inline input limit');
  if (Object.hasOwn(value, 'templateRef')) {
    const template = value.templateRef;
    if (!record(template) || !Object.keys(template).every(key => ['id', 'version', 'inputs'].includes(key))
      || !identifier(template.id) || !record(template.inputs)
      || (Object.hasOwn(template, 'version') && !identifier(template.version))) invalid('Invalid Job plan template reference');
    return structuredClone(value) as unknown as PlanRequest;
  }
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 20) {
    return invalid('Expected 1–20 Job plan steps');
  }
  const earlier = new Set<string>();
  for (const step of value.steps) {
    if (!record(step) || Object.keys(step).length !== 4 || !identifier(step.id) || earlier.has(step.id)
      || !identifier(step.toolId) || !identifier(step.version) || !record(step.inputs)) {
      invalid('Invalid or duplicate Job plan step');
    }
    for (const [key, input] of Object.entries(step.inputs)) {
      if (!identifier(key) || !record(input) || Object.keys(input).length !== 1) invalid('Invalid input binding');
      if (Object.hasOwn(input, 'literal')) continue;
      if (outputReference(input.stepOutput, earlier)) continue;
      if (Array.isArray(input.template) && input.template.length > 0 && input.template.every(part =>
        typeof part === 'string' || outputReference(part, earlier))) continue;
      invalid('Input bindings must reference an earlier step');
    }
    earlier.add(step.id);
  }
  return structuredClone(value) as unknown as PlanRequest;
}

function canonical(value: PlanValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

/** This algorithm must remain available for replay of hashVersion 1 rows. */
export function fingerprintPlanRequest(request: PlanRequest): { hashVersion: 1; hash: string } {
  const input = {
    schemaVersion: request.schemaVersion,
    ...('steps' in request ? { steps: request.steps } : { templateRef: request.templateRef }),
  } as unknown as PlanValue;
  return { hashVersion: 1, hash: createHash('sha256').update(canonical(input)).digest('hex') };
}
