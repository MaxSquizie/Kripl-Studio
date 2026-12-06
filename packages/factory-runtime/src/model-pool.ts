import type { FactoryModelLease, FactoryModelProfile, FactoryModelRequest, FactoryResourceGroup } from "@kripl/core";

const positive = (v: number) => Number.isSafeInteger(v) && v > 0;

export class FactoryModelPool {
  private readonly models: FactoryModelProfile[];
  private readonly groups: Map<string, number>;
  private readonly leases = new Map<string, FactoryModelProfile>();
  private readonly available = new Set<string>();
  private nextLease = 0;

  constructor(models: readonly FactoryModelProfile[], groups: readonly FactoryResourceGroup[]) {
    this.models = structuredClone([...models]);
    this.groups = new Map(groups.map(g => [g.id, g.maxConcurrent]));
    if (this.groups.size !== groups.length || groups.some(g => !g.id.trim() || !positive(g.maxConcurrent))) throw new Error("Invalid resource group");
    const ids = new Set<string>();
    for (const model of this.models) {
      if (!model.id.trim() || ids.has(model.id) || !this.groups.has(model.resourceGroup) ||
          !positive(model.maxConcurrent) || !model.connection.modelId.trim() || !model.roles.length) throw new Error("Invalid model profile");
      ids.add(model.id);
      const url = new URL(model.connection.endpoint);
      if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
          url.username || url.password || url.search || url.hash) throw new Error("Only explicit loopback model endpoints are supported");
    }
  }

  setAvailable(modelId: string, value: boolean): void {
    if (!this.models.some(m => m.id === modelId)) throw new Error("Unknown model");
    if (value) this.available.add(modelId);
    else this.available.delete(modelId);
  }

  acquire(request: FactoryModelRequest): FactoryModelLease | null {
    const active = [...this.leases.values()];
    const model = this.models.find(m =>
      (!request.preferredModelId || m.id === request.preferredModelId) &&
      this.available.has(m.id) && m.roles.includes(request.role) &&
      request.requiredCapabilities.every(c => m.capabilities.includes(c)) &&
      active.filter(a => a.id === m.id).length < m.maxConcurrent &&
      active.filter(a => a.resourceGroup === m.resourceGroup).length < this.groups.get(m.resourceGroup)!);
    if (!model) return null;
    const id = "lease-" + ++this.nextLease;
    this.leases.set(id, model);
    return { id, model: structuredClone(model) };
  }

  release(leaseId: string): boolean {
    return this.leases.delete(leaseId);
  }
}
