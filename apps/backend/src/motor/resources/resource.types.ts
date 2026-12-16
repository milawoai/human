export type ResourceKey = string;
export type LeasePriorityClass = 'interactive' | 'background';
export type LeaseState = 'active' | 'draining' | 'released';

export interface ResourceRequirement {
  key: ResourceKey;
  units?: number;
  defaultCapacity?: number;
}
export interface LeaseHolder {
  class: LeasePriorityClass;
  ownerId: string;
  label: string;
  stepId?: string;
}
export interface ResourceLease {
  readonly leaseId: string;
  readonly key: ResourceKey;
  readonly units: number;
  readonly holder: Readonly<LeaseHolder>;
  readonly acquiredAt: number;
  readonly state: LeaseState;
}
export interface PublicResourceStatus {
  key: ResourceKey;
  capacity: number;
  fenced: boolean;
  interactiveWaitingCount: number;
  activeCount: number;
  drainingCount: number;
}
export interface ResourceBusyInfo extends PublicResourceStatus {
  holders: Array<LeaseHolder & { draining: boolean }>;
}
export type ResourcePoolChangeReason =
  | 'acquired'
  | 'draining'
  | 'released'
  | 'drained'
  | 'fenced'
  | 'fence_cleared'
  | 'interactive_waiting'
  | 'capacity_changed';
export interface ResourcePoolChangeEvent extends PublicResourceStatus {
  reason: ResourcePoolChangeReason;
  timestamp: number;
}
export type Acquisition =
  | { ok: true; leases: ResourceLease[] }
  | { ok: false; blockedBy: ResourceBusyInfo };
