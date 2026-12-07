import type { ModelDescriptor } from "@kripl/core";
import type { RoleName } from "./types.ts";
import { ROLE_NAMES } from "./types.ts";

export class CapacityAllocatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CapacityAllocatorError";
  }
}

export interface ModelPoolEntryConfig {
  model: ModelDescriptor;
  role: RoleName;
  capabilities: string[];
  resourceGroups: string[];
  capacity: number;
}

export interface ResourceGroupConfig {
  id: string;
  capacity: number;
}

export interface ModelPoolConfig {
  entries: ModelPoolEntryConfig[];
  resourceGroups: ResourceGroupConfig[];
}

export interface AllocationRequest {
  modelId: string;
  role: RoleName;
  capabilities: string[];
  resourceGroups: string[];
}

export interface ModelLease {
  leaseId: string;
  modelId: string;
  role: RoleName;
}

export interface PoolEntrySnapshot {
  modelId: string;
  role: RoleName;
  capabilities: string[];
  resourceGroups: string[];
  capacity: number;
  free: number;
}

export interface PoolGroupSnapshot {
  id: string;
  capacity: number;
  free: number;
}

export interface PoolSnapshot {
  entries: PoolEntrySnapshot[];
  groups: PoolGroupSnapshot[];
}

interface PoolEntry {
  modelId: string;
  role: RoleName;
  capabilities: ReadonlySet<string>;
  resourceGroups: ReadonlySet<string>;
  capacity: number;
  free: number;
}

interface PoolGroup {
  id: string;
  capacity: number;
  free: number;
}

function validateDescriptor(model: ModelDescriptor): void {
  if (typeof model.id !== "string" || model.id.trim().length === 0) {
    throw new CapacityAllocatorError("model descriptor requires a non-empty id");
  }
  if (typeof model.provider !== "string" || model.provider.trim().length === 0) {
    throw new CapacityAllocatorError(`model "${model.id}" requires a non-empty provider`);
  }
  if (typeof model.name !== "string" || model.name.trim().length === 0) {
    throw new CapacityAllocatorError(`model "${model.id}" requires a non-empty name`);
  }
}

export class CapacityAllocator {
  private readonly entries: PoolEntry[] = [];
  private readonly groups: PoolGroup[] = [];
  private readonly leases = new Map<string, { entry: PoolEntry; groups: PoolGroup[] }>();
  private nextLeaseId = 1;

  constructor(config: ModelPoolConfig) {
    const groupById = new Map<string, ResourceGroupConfig>();
    for (const group of config.resourceGroups) {
      if (typeof group.id !== "string" || group.id.trim().length === 0) {
        throw new CapacityAllocatorError("resource group id must be a non-empty string");
      }
      if (groupById.has(group.id)) {
        throw new CapacityAllocatorError(`duplicate resource group "${group.id}"`);
      }
      if (!Number.isInteger(group.capacity) || group.capacity <= 0) {
        throw new CapacityAllocatorError(`resource group "${group.id}" requires a positive integer capacity`);
      }
      groupById.set(group.id, group);
    }
    const seenEntries = new Set<string>();
    for (const entry of config.entries) {
      validateDescriptor(entry.model);
      if (!ROLE_NAMES.includes(entry.role)) {
        throw new CapacityAllocatorError(`unknown role name "${entry.role}"`);
      }
      if (!Number.isInteger(entry.capacity) || entry.capacity <= 0) {
        throw new CapacityAllocatorError(
          `model "${entry.model.id}" role "${entry.role}" requires a positive integer capacity`
        );
      }
      const key = `${entry.model.id}\u0000${entry.role}`;
      if (seenEntries.has(key)) {
        throw new CapacityAllocatorError(`duplicate pool entry for model "${entry.model.id}" role "${entry.role}"`);
      }
      seenEntries.add(key);
      const entryGroups = new Set(entry.resourceGroups);
      for (const groupId of entry.resourceGroups) {
        if (!groupById.has(groupId)) {
          throw new CapacityAllocatorError(
            `model "${entry.model.id}" references undeclared resource group "${groupId}"`
          );
        }
      }
      this.entries.push({
        modelId: entry.model.id,
        role: entry.role,
        capabilities: new Set(entry.capabilities),
        resourceGroups: entryGroups,
        capacity: entry.capacity,
        free: entry.capacity
      });
    }
    for (const group of config.resourceGroups) {
      this.groups.push({ id: group.id, capacity: group.capacity, free: group.capacity });
    }
  }

  acquire(request: AllocationRequest): ModelLease {
    for (const groupId of request.resourceGroups) {
      if (!this.groups.some((group) => group.id === groupId)) {
        throw new CapacityAllocatorError(`unknown resource group "${groupId}"`);
      }
    }
    const candidates = this.entries.filter(
      (entry) =>
        entry.modelId === request.modelId &&
        entry.role === request.role &&
        entry.free > 0 &&
        request.capabilities.every((capability) => entry.capabilities.has(capability)) &&
        request.resourceGroups.every((groupId) => entry.resourceGroups.has(groupId))
    );
    const bounded = candidates
      .map((entry) => ({
        entry,
        groups: request.resourceGroups.map(
          (groupId) => this.groups.find((group) => group.id === groupId)!
        ),
        available: Math.min(
          entry.free,
          ...request.resourceGroups.map((groupId) => this.groups.find((group) => group.id === groupId)!.free)
        )
      }))
      .filter((candidate) => candidate.available > 0)
      .sort((a, b) => a.available - b.available);
    const chosen = bounded[0];
    if (!chosen) {
      throw new CapacityAllocatorError(
        `no available capacity for model "${request.modelId}" role "${request.role}"`
      );
    }
    chosen.entry.free -= 1;
    for (const group of chosen.groups) {
      group.free -= 1;
    }
    const leaseId = `lease-${this.nextLeaseId}`;
    this.nextLeaseId += 1;
    this.leases.set(leaseId, { entry: chosen.entry, groups: chosen.groups });
    return { leaseId, modelId: chosen.entry.modelId, role: chosen.entry.role };
  }

  release(leaseId: string): void {
    const lease = this.leases.get(leaseId);
    if (!lease) {
      throw new CapacityAllocatorError(`unknown lease "${leaseId}"`);
    }
    lease.entry.free += 1;
    for (const group of lease.groups) {
      group.free += 1;
    }
    this.leases.delete(leaseId);
  }

  listModels(): ModelDescriptor[] {
    const seen = new Set<string>();
    const models: ModelDescriptor[] = [];
    for (const entry of this.entries) {
      if (seen.has(entry.modelId)) {
        continue;
      }
      seen.add(entry.modelId);
      models.push({ provider: "local", id: entry.modelId, name: entry.modelId, local: true });
    }
    return models;
  }

  snapshot(): PoolSnapshot {
    return {
      entries: this.entries.map((entry) => ({
        modelId: entry.modelId,
        role: entry.role,
        capabilities: [...entry.capabilities],
        resourceGroups: [...entry.resourceGroups],
        capacity: entry.capacity,
        free: entry.free
      })),
      groups: this.groups.map((group) => ({ id: group.id, capacity: group.capacity, free: group.free }))
    };
  }
}