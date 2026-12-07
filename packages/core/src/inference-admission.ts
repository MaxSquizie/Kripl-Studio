import type { EndpointValidator } from "./model-registry.js";

export class AdmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdmissionError";
  }
}

export class AdmissionBudgetError extends AdmissionError {
  constructor(message: string) {
    super(message);
    this.name = "AdmissionBudgetError";
  }
}

export interface AdmissionServerConfig {
  id: string;
  url: string;
  capacity: number;
  modelIds?: string[];
}

export interface AdmissionSchedulerConfig {
  servers: AdmissionServerConfig[];
  validateEndpoint?: EndpointValidator;
  tokenBudget?: number;
}

export interface AdmissionRequest {
  requestId: string;
  modelId: string;
  serverId?: string;
  pinned?: boolean;
  tokens?: number;
}

export interface AdmissionDecisionAdmitted {
  status: "admitted";
  leaseId: string;
  requestId: string;
  serverId: string;
}

export interface AdmissionDecisionWaiting {
  status: "waiting";
  requestId: string;
  queuePosition: number;
}

export type AdmissionDecision = AdmissionDecisionAdmitted | AdmissionDecisionWaiting;

export interface AdmissionServerSnapshot {
  id: string;
  capacity: number;
  free: number;
}

export interface AdmissionWaitingSnapshot {
  requestId: string;
  modelId: string;
  pinnedServerId: string | null;
  pinned: boolean;
  tokens: number;
}

export interface AdmissionSnapshot {
  servers: AdmissionServerSnapshot[];
  waiting: AdmissionWaitingSnapshot[];
  reservedTokens: number;
  tokenBudget: number | null;
}

interface ServerState {
  id: string;
  capacity: number;
  free: number;
  normalizedUrl: string;
  modelIds: ReadonlySet<string> | null;
}

interface WaitEntry {
  request: AdmissionRequest;
}

interface LeaseState {
  requestId: string;
  serverId: string;
  tokens: number;
}

function validateServerConfig(config: AdmissionServerConfig): void {
  if (typeof config?.id !== "string" || config.id.trim().length === 0) {
    throw new AdmissionError("admission server requires a non-empty id");
  }
  if (typeof config.url !== "string" || config.url.trim().length === 0) {
    throw new AdmissionError(`admission server "${config.id}" requires a non-empty URL`);
  }
  if (!Number.isInteger(config.capacity) || config.capacity <= 0) {
    throw new AdmissionError(`admission server "${config.id}" requires a positive integer capacity`);
  }
  if (config.modelIds !== undefined) {
    if (!Array.isArray(config.modelIds) || config.modelIds.some((id) => typeof id !== "string" || id.trim().length === 0)) {
      throw new AdmissionError(`admission server "${config.id}" has an invalid model id list`);
    }
    if (config.modelIds.length === 0) {
      throw new AdmissionError(`admission server "${config.id}" requires a non-empty model id list when restricted`);
    }
    if (new Set(config.modelIds).size !== config.modelIds.length) {
      throw new AdmissionError(`admission server "${config.id}" has duplicate model ids`);
    }
  }
}

export class InferenceAdmissionScheduler {
  private readonly validateEndpoint: EndpointValidator;
  private readonly servers: ServerState[] = [];
  private readonly serverById = new Map<string, ServerState>();
  private readonly waiting: WaitEntry[] = [];
  private readonly leases = new Map<string, LeaseState>();
  private readonly tokenBudget: number | null;
  private reservedTokens = 0;
  private nextLeaseId = 1;

  constructor(config: AdmissionSchedulerConfig) {
    if (typeof config?.validateEndpoint !== "function") {
      throw new AdmissionError("admission scheduler requires an endpoint validator");
    }
    if (!Array.isArray(config.servers) || config.servers.length === 0) {
      throw new AdmissionError("admission scheduler requires at least one server");
    }
    if (config.tokenBudget !== undefined && (!Number.isInteger(config.tokenBudget) || config.tokenBudget < 0)) {
      throw new AdmissionError("admission token budget must be a non-negative integer");
    }
    this.validateEndpoint = config.validateEndpoint;
    this.tokenBudget = config.tokenBudget ?? null;
    const seenIds = new Set<string>();
    for (const serverConfig of config.servers) {
      validateServerConfig(serverConfig);
      if (seenIds.has(serverConfig.id)) {
        throw new AdmissionError(`duplicate admission server "${serverConfig.id}"`);
      }
      seenIds.add(serverConfig.id);
      let normalizedUrl: string;
      try {
        normalizedUrl = this.validateEndpoint(serverConfig.url);
      } catch {
        throw new AdmissionError(`endpoint validator rejected server "${serverConfig.id}"`);
      }
      if (typeof normalizedUrl !== "string" || normalizedUrl.trim().length === 0) {
        throw new AdmissionError(`endpoint validator returned an invalid URL for server "${serverConfig.id}"`);
      }
      const state: ServerState = {
        id: serverConfig.id,
        capacity: serverConfig.capacity,
        free: serverConfig.capacity,
        normalizedUrl,
        modelIds: serverConfig.modelIds ? new Set(serverConfig.modelIds) : null
      };
      this.servers.push(state);
      this.serverById.set(state.id, state);
    }
  }

  submit(request: AdmissionRequest): AdmissionDecision {
    this.validateRequest(request);
    const tokens = request.tokens ?? 0;
    if (this.tokenBudget !== null && tokens > this.tokenBudget - this.reservedTokens) {
      throw new AdmissionBudgetError(
        `token budget exhausted: request "${request.requestId}" needs ${tokens} of ${this.tokenBudget - this.reservedTokens} remaining`
      );
    }
    const pinned = request.pinned === true;
    if (pinned && typeof request.serverId !== "string") {
      throw new AdmissionError(`pinned request "${request.requestId}" requires a serverId`);
    }
    const hosting = this.servers.filter((server) => this.hosts(server, request.modelId));
    if (hosting.length === 0) {
      throw new AdmissionError(`no admission server hosts model "${request.modelId}"`);
    }
    if (typeof request.serverId === "string") {
      const server = this.serverById.get(request.serverId);
      if (!server) {
        throw new AdmissionError(`unknown admission server "${request.serverId}"`);
      }
      if (!this.hosts(server, request.modelId)) {
        throw new AdmissionError(`admission server "${server.id}" does not host model "${request.modelId}"`);
      }
      if (server.free > 0) {
        return this.admit(request, server);
      }
      this.waiting.push({ request });
      return { status: "waiting", requestId: request.requestId, queuePosition: this.waiting.length };
    }
    const available = hosting.find((server) => server.free > 0);
    if (available) {
      return this.admit(request, available);
    }
    this.waiting.push({ request });
    return { status: "waiting", requestId: request.requestId, queuePosition: this.waiting.length };
  }

  release(requestId: string): void {
    const lease = this.leases.get(requestId);
    if (!lease) {
      throw new AdmissionError(`unknown admission "${requestId}"`);
    }
    const server = this.serverById.get(lease.serverId);
    if (server) {
      server.free += 1;
    }
    this.reservedTokens -= lease.tokens;
    this.leases.delete(requestId);
    this.dispatchWaiting();
  }

  snapshot(): AdmissionSnapshot {
    return {
      servers: this.servers.map((server) => ({
        id: server.id,
        capacity: server.capacity,
        free: server.free
      })),
      waiting: this.waiting.map(({ request }) => ({
        requestId: request.requestId,
        modelId: request.modelId,
        pinnedServerId: typeof request.serverId === "string" ? request.serverId : null,
        pinned: request.pinned === true,
        tokens: request.tokens ?? 0
      })),
      reservedTokens: this.reservedTokens,
      tokenBudget: this.tokenBudget
    };
  }

  private hosts(server: ServerState, modelId: string): boolean {
    return server.modelIds === null || server.modelIds.has(modelId);
  }

  private validateRequest(request: AdmissionRequest): void {
    if (typeof request?.requestId !== "string" || request.requestId.trim().length === 0) {
      throw new AdmissionError("admission request requires a non-empty requestId");
    }
    if (typeof request.modelId !== "string" || request.modelId.trim().length === 0) {
      throw new AdmissionError(`admission request "${request.requestId}" requires a non-empty modelId`);
    }
    if (request.tokens !== undefined && (!Number.isInteger(request.tokens) || request.tokens < 0)) {
      throw new AdmissionError(`admission request "${request.requestId}" requires a non-negative integer token estimate`);
    }
    if (this.leases.has(request.requestId)) {
      throw new AdmissionError(`admission request "${request.requestId}" is already admitted`);
    }
    if (this.waiting.some((entry) => entry.request.requestId === request.requestId)) {
      throw new AdmissionError(`admission request "${request.requestId}" is already waiting`);
    }
  }

  private admit(request: AdmissionRequest, server: ServerState): AdmissionDecisionAdmitted {
    server.free -= 1;
    const tokens = request.tokens ?? 0;
    this.reservedTokens += tokens;
    const leaseId = `admission-${this.nextLeaseId}`;
    this.nextLeaseId += 1;
    this.leases.set(request.requestId, { requestId: request.requestId, serverId: server.id, tokens });
    return { status: "admitted", leaseId, requestId: request.requestId, serverId: server.id };
  }

  private dispatchWaiting(): void {
    for (let index = 0; index < this.waiting.length; ) {
      const entry = this.waiting[index] as WaitEntry;
      const tokens = entry.request.tokens ?? 0;
      const budgetBlocked =
        this.tokenBudget !== null && tokens > this.tokenBudget - this.reservedTokens;
      if (!budgetBlocked && typeof entry.request.serverId === "string") {
        const server = this.serverById.get(entry.request.serverId);
        if (server && this.hosts(server, entry.request.modelId) && server.free > 0) {
          this.admit(entry.request, server);
          this.waiting.splice(index, 1);
          continue;
        }
      } else if (!budgetBlocked) {
        const available = this.servers.find(
          (server) => server.free > 0 && this.hosts(server, entry.request.modelId)
        );
        if (available) {
          this.admit(entry.request, available);
          this.waiting.splice(index, 1);
          continue;
        }
      }
      index += 1;
    }
  }
}