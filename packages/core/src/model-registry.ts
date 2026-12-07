import type { ModelDescriptor } from "./model-provider.js";

export const MODEL_REGISTRY_ROLES = ["director", "judge", "researcher", "worker"] as const;

export type ModelRegistryRole = (typeof MODEL_REGISTRY_ROLES)[number];

export type EndpointValidator = (serverUrl: string) => string;

export class ModelRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelRegistryError";
  }
}

export interface ModelRegistryEntryInput {
  role: ModelRegistryRole;
  name: string;
  model: ModelDescriptor;
  serverUrl: string;
  priority?: number;
}

export interface ResolvedModelRegistryEntry {
  role: ModelRegistryRole;
  name: string;
  model: ModelDescriptor;
  serverUrl: string;
  normalizedServerUrl: string;
  priority: number;
}

function entryKey(role: ModelRegistryRole, name: string): string {
  return `${role}\u0000${name}`;
}

export class ModelRegistry {
  private readonly validateEndpoint: EndpointValidator | null;
  private readonly entries = new Map<string, ResolvedModelRegistryEntry>();

  constructor(validateEndpoint?: EndpointValidator) {
    this.validateEndpoint = typeof validateEndpoint === "function" ? validateEndpoint : null;
  }

  register(input: ModelRegistryEntryInput): void {
    if (!this.validateEndpoint) {
      throw new ModelRegistryError("model registry requires an endpoint validator");
    }
    if (!MODEL_REGISTRY_ROLES.includes(input.role)) {
      throw new ModelRegistryError(`unknown model registry role "${String(input.role)}"`);
    }
    if (typeof input.name !== "string" || input.name.trim().length === 0) {
      throw new ModelRegistryError(`role "${input.role}" requires a non-empty entry name`);
    }
    if (typeof input.model?.id !== "string" || input.model.id.trim().length === 0) {
      throw new ModelRegistryError(`model entry "${input.name}" requires a non-empty model id`);
    }
    if (typeof input.model.provider !== "string" || input.model.provider.trim().length === 0) {
      throw new ModelRegistryError(`model "${input.model.id}" requires a non-empty provider`);
    }
    if (typeof input.model.name !== "string" || input.model.name.trim().length === 0) {
      throw new ModelRegistryError(`model "${input.model.id}" requires a non-empty name`);
    }
    if (typeof input.serverUrl !== "string" || input.serverUrl.trim().length === 0) {
      throw new ModelRegistryError(`model entry "${input.name}" requires a non-empty server URL`);
    }
    const priority = input.priority ?? 0;
    if (!Number.isInteger(priority)) {
      throw new ModelRegistryError(`model entry "${input.name}" requires an integer priority`);
    }
    const key = entryKey(input.role, input.name);
    if (this.entries.has(key)) {
      throw new ModelRegistryError(`duplicate model entry "${input.name}" for role "${input.role}"`);
    }
    let normalizedServerUrl: string;
    try {
      normalizedServerUrl = this.validateEndpoint(input.serverUrl);
    } catch {
      throw new ModelRegistryError(
        `endpoint validator rejected server "${input.serverUrl}" for model entry "${input.name}"`
      );
    }
    if (typeof normalizedServerUrl !== "string" || normalizedServerUrl.trim().length === 0) {
      throw new ModelRegistryError(
        `endpoint validator returned an invalid URL for model entry "${input.name}"`
      );
    }
    this.entries.set(key, {
      role: input.role,
      name: input.name,
      model: { ...input.model },
      serverUrl: input.serverUrl,
      normalizedServerUrl,
      priority
    });
  }

  unregister(role: ModelRegistryRole, name: string): void {
    if (!MODEL_REGISTRY_ROLES.includes(role)) {
      throw new ModelRegistryError(`unknown model registry role "${String(role)}"`);
    }
    this.entries.delete(entryKey(role, name));
  }

  list(role: ModelRegistryRole): ResolvedModelRegistryEntry[] {
    if (!MODEL_REGISTRY_ROLES.includes(role)) {
      throw new ModelRegistryError(`unknown model registry role "${String(role)}"`);
    }
    if (!this.validateEndpoint) {
      throw new ModelRegistryError("model registry requires an endpoint validator");
    }
    return [...this.entries.values()]
      .filter((entry) => entry.role === role)
      .sort(
        (a, b) => b.priority - a.priority || a.name.localeCompare(b.name)
      );
  }

  resolve(role: ModelRegistryRole): ResolvedModelRegistryEntry[] {
    const entries = this.list(role);
    if (entries.length === 0) {
      throw new ModelRegistryError(`no model entries registered for role "${role}"`);
    }
    return entries;
  }
}