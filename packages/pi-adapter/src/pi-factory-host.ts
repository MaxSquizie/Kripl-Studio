import type { AgentRuntime, FactoryAgentHost, FactoryAgentLaunch, LocalModelSelection, PermissionPolicy } from "@kripl/core";
import { factoryPermissionPolicy } from "@kripl/permissions";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PiAgentRuntime } from "./pi-agent-runtime.js";

export interface PiFactoryHostOptions {
  storageRoot: string;
  permissionPolicy: PermissionPolicy;
  autoConfirmRequests?: boolean;
  resolveApiKey?(connection: LocalModelSelection): Promise<string | undefined>;
}

export class PiFactoryAgentHost implements FactoryAgentHost {
  constructor(private readonly options: PiFactoryHostOptions) {}

  async create(launch: FactoryAgentLaunch): Promise<AgentRuntime> {
    if ((launch.access !== (launch.role === "worker" ? "worker" : "read-only") && !((launch.role === "director" || launch.role === "judge" || launch.role === "critic") && launch.access === "no-tools")) ||
        !launch.model.roles.includes(launch.role) || !launch.model.capabilities.includes("tools") ||
        (launch.access === "worker" && !Array.isArray(launch.allowedPaths))) throw new Error("Invalid factory agent launch");
    const storage = resolve(this.options.storageRoot);
    await mkdir(storage, { recursive: true });
    const directory = await mkdtemp(join(storage, "session-"));
    const connection = launch.model.connection;
    const apiKey = await this.options.resolveApiKey?.(connection);
    return new PiAgentRuntime({
      agentDir: join(directory, "agent"),
      sessionDir: join(directory, "sessions"),
      localModel: {
        baseUrl: connection.endpoint, modelId: connection.modelId,
        ...(connection.server ? { server: connection.server } : {}),
        ...(apiKey ? { apiKey } : {}),
        supportsVision: launch.model.capabilities.includes("images")
      },
      modelSystemPrompt: launch.systemInstruction,
      networkMode: "offline",
      permissionPolicy: factoryPermissionPolicy(this.options.permissionPolicy, this.options.autoConfirmRequests === true),
      factoryAccess: { access: launch.access, allowedPaths: launch.access === "worker" ? [...launch.allowedPaths!] : [] }
    });
  }
}
