import type { NetworkMode, PermissionPolicy } from "@kripl/core";
import { DEFAULT_PERMISSION_POLICY, effectivePermissionPolicy } from "@kripl/permissions";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  KRIPL_PI_PROVIDER,
  type PiLocalModelConfig,
  writePiLocalModelConfig
} from "./pi-local-config.js";
import { writePiModelTuning } from "./pi-model-tuning.js";
import { PiRpcProcess } from "./rpc-process.js";

type JsonRecord = Record<string, unknown>;

export const FACTORY_AGENT_ROLES = ["director", "worker", "judge"] as const;

export type FactoryAgentRole = (typeof FACTORY_AGENT_ROLES)[number];

export interface FactoryAgentTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  contextTokens?: number;
}

export interface FactoryAgentTurnRequest {
  role: FactoryAgentRole;
  workspacePath: string;
  prompt: string;
  writeScope?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface FactoryAgentTurnResult {
  role: FactoryAgentRole;
  response: string;
  usage: FactoryAgentTurnUsage | null;
  sessionId: string | undefined;
}

export interface FactoryAgentHost {
  readonly id: string;
  runTurn(request: FactoryAgentTurnRequest): Promise<FactoryAgentTurnResult>;
  dispose(): Promise<void>;
}

export interface PiFactoryAgentHostOptions {
  agentDir: string;
  localModel: PiLocalModelConfig;
  permissionPolicy?: PermissionPolicy;
  networkMode?: NetworkMode;
  roleInstructions?: Partial<Record<FactoryAgentRole, string>>;
  defaultTurnTimeoutMs?: number;
}

const DEFAULT_TURN_TIMEOUT_MS = 600_000;

const FACTORY_GUARD_EXTENSION_SOURCE = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

interface FactoryAgentConfig {
  version?: unknown;
  role?: unknown;
  writeScope?: unknown;
  readAllowed?: unknown;
  writeAllowed?: unknown;
}

const CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "kripl-factory-agent.json");

const READ_TOOLS = new Set(["read", "ls", "grep", "find"]);
const WRITE_TOOLS = new Set(["write", "edit"]);

function loadConfig(): FactoryAgentConfig | undefined {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as FactoryAgentConfig;
    if (parsed?.version === 1) return parsed;
  } catch {}
  return undefined;
}

function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\\\/g, "/").toLowerCase();
  const name = normalized.split("/").at(-1) ?? "";
  return (
    normalized.includes("/.git/") ||
    normalized.endsWith("/.git") ||
    normalized.includes("/.ssh/") ||
    normalized.includes("/node_modules/") ||
    name === ".env" ||
    name.startsWith(".env.")
  );
}

function workspaceViolation(target: string, cwd: string): string | undefined {
  const rel = relative(cwd, target);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    return "outside the workspace";
  }
  let current = cwd;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      return undefined;
    }
    if (stats.isSymbolicLink()) {
      return \`symlink component "\${part}"\`;
    }
  }
  return undefined;
}

function withinScope(rel: string, scope: string[]): boolean {
  const normalized = rel.split(sep).join("/").toLowerCase();
  return scope.some((entry) => {
    const scopePath = entry.split(/[\\\\/]+/).join("/").replace(/\\/+$/, "").toLowerCase();
    return normalized === scopePath || normalized.startsWith(\`\${scopePath}/\`);
  });
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    const config = loadConfig();
    if (!config || typeof config.role !== "string") {
      return { block: true, reason: "Factory agent configuration is unavailable; the tool call fails closed." };
    }

    const tool = event.toolName;
    const input = (event.input ?? {}) as Record<string, unknown>;
    let cwd = ctx.cwd;
    try {
      cwd = realpathSync(ctx.cwd);
    } catch {}

    const rawPath = typeof input.path === "string" && input.path ? input.path : ".";
    const target = resolve(cwd, rawPath);

    if (READ_TOOLS.has(tool)) {
      if (config.readAllowed !== true) {
        return { block: true, reason: \`Reads are blocked by the Kripl permission policy for role "\${config.role}".\` };
      }
      const violation = workspaceViolation(target, cwd);
      if (violation) {
        return { block: true, reason: \`Blocked factory path: \${violation} (\${target}).\` };
      }
      if (isSensitivePath(target)) {
        return { block: true, reason: \`Blocked factory read of sensitive path \${target}.\` };
      }
      return undefined;
    }

    if (WRITE_TOOLS.has(tool) && config.role === "worker") {
      if (config.writeAllowed !== true) {
        return { block: true, reason: \`Writes are blocked by the Kripl permission policy for role "\${config.role}".\` };
      }
      const rawScope = input.path;
      if (typeof rawScope !== "string" || !rawScope) {
        return { block: true, reason: \`Factory write tool call is missing a path: \${tool}.\` };
      }
      const violation = workspaceViolation(target, cwd);
      if (violation) {
        return { block: true, reason: \`Blocked factory path: \${violation} (\${target}).\` };
      }
      if (isSensitivePath(target)) {
        return { block: true, reason: \`Blocked factory write to sensitive path \${target}.\` };
      }
      const rel = relative(cwd, target).split(sep).join("/");
      const scope = Array.isArray(config.writeScope) ? (config.writeScope as string[]) : [];
      if (!withinScope(rel, scope)) {
        return { block: true, reason: \`Blocked factory write outside the task write scope: \${target}.\` };
      }
      return undefined;
    }

    return { block: true, reason: \`Tool "\${tool}" is not permitted for the factory "\${config.role}" role.\` };
  });
}
`;

function responseError(response: JsonRecord): string | undefined {
  if (response.success === false) {
    return typeof response.error === "string" ? response.error : "Pi RPC request failed.";
  }
  return undefined;
}

function assertSuccess(response: JsonRecord): void {
  const error = responseError(response);
  if (error) throw new Error(error);
}

function assertRole(value: string): FactoryAgentRole {
  if ((FACTORY_AGENT_ROLES as readonly string[]).includes(value)) {
    return value as FactoryAgentRole;
  }
  throw new Error(`Unknown factory agent role "${value}".`);
}

function assertWorkspacePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || !isAbsolute(trimmed) || !existsSync(trimmed) || !statSync(trimmed).isDirectory()) {
    throw new Error("Factory workspace path must be an existing absolute directory.");
  }
  return trimmed;
}

function normalizeWriteScope(
  role: FactoryAgentRole,
  scope: readonly string[] | undefined
): string[] {
  if (role !== "worker") {
    if (scope && scope.length > 0) {
      throw new Error(`Factory role "${role}" must not receive a task write scope.`);
    }
    return [];
  }
  if (!scope || scope.length === 0) {
    throw new Error("Factory worker turns require a non-empty task write scope.");
  }
  const normalized: string[] = [];
  for (const entry of scope) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error("Factory task write scope entries must be non-empty strings.");
    }
    const trimmed = entry.trim();
    if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
      throw new Error("Factory task write scopes must be workspace-relative paths.");
    }
    const parts = trimmed.split(/[\\/]+/).filter((part) => part && part !== ".");
    if (parts.some((part) => part === "..")) {
      throw new Error("Factory task write scopes must not traverse parent directories.");
    }
    if (parts.length === 0) {
      throw new Error("Factory task write scopes must not resolve to the workspace root.");
    }
    normalized.push(parts.join("/"));
  }
  return normalized;
}

function resolveTimeoutMs(requested: number | undefined, fallback: number): number {
  if (requested === undefined) return fallback;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error("Factory agent turn timeout must be a positive number of milliseconds.");
  }
  return Math.floor(requested);
}

function collectUsage(usage: FactoryAgentTurnUsage, message: JsonRecord): void {
  const raw = message.usage;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const record = raw as JsonRecord;
  if (typeof record.input === "number" && Number.isFinite(record.input)) {
    usage.inputTokens = (usage.inputTokens ?? 0) + Math.max(0, Math.floor(record.input));
  }
  if (typeof record.output === "number" && Number.isFinite(record.output)) {
    usage.outputTokens = (usage.outputTokens ?? 0) + Math.max(0, Math.floor(record.output));
  }
  if (typeof record.input === "number" && Number.isFinite(record.input)) {
    usage.contextTokens = Math.max(0, Math.floor(record.input));
  }
}

export class PiFactoryAgentHost implements FactoryAgentHost {
  readonly id = "agent:pi-factory";

  constructor(private readonly options: PiFactoryAgentHostOptions) {}

  async runTurn(request: FactoryAgentTurnRequest): Promise<FactoryAgentTurnResult> {
    const role = assertRole(request.role);
    const workspacePath = assertWorkspacePath(request.workspacePath);
    const prompt = request.prompt.trim();
    if (!prompt) {
      throw new Error("Factory agent turn prompt must not be empty.");
    }
    const writeScope = normalizeWriteScope(role, request.writeScope);
    const timeoutMs = resolveTimeoutMs(
      request.timeoutMs,
      this.options.defaultTurnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
    );
    if (request.signal?.aborted) {
      throw new Error("Factory agent turn was aborted before it started.");
    }

    await this.prepareTurn(role, writeScope);
    return this.executeTurn(role, workspacePath, prompt, timeoutMs, request.signal);
  }

  async dispose(): Promise<void> {}

  private async prepareTurn(role: FactoryAgentRole, writeScope: string[]): Promise<void> {
    const { agentDir } = this.options;
    if (!agentDir) {
      throw new Error("PiFactoryAgentHost requires a dedicated factory agent directory.");
    }

    const effective = effectivePermissionPolicy(
      this.options.permissionPolicy ?? DEFAULT_PERMISSION_POLICY,
      this.options.networkMode ?? "online"
    );

    await rm(join(agentDir, "extensions"), { recursive: true, force: true });
    await mkdir(join(agentDir, "extensions"), { recursive: true });

    const instruction = this.options.roleInstructions?.[role]?.trim();
    await Promise.all([
      writePiLocalModelConfig(agentDir, this.options.localModel),
      writePiModelTuning(agentDir, instruction ? { systemPrompt: instruction } : {}),
      writeFile(
        join(agentDir, "kripl-factory-agent.json"),
        `${JSON.stringify(
          {
            version: 1,
            role,
            writeScope,
            readAllowed: (effective.rules["filesystem.read.workspace"] ?? "ask") === "allow",
            writeAllowed: (effective.rules["filesystem.write.workspace"] ?? "ask") === "allow"
          },
          null,
          2
        )}\n`,
        { encoding: "utf8", mode: 0o600 }
      ),
      writeFile(join(agentDir, "extensions", "kripl-factory-guard.ts"), FACTORY_GUARD_EXTENSION_SOURCE, {
        encoding: "utf8",
        mode: 0o600
      })
    ]);
  }

  private async executeTurn(
    role: FactoryAgentRole,
    workspacePath: string,
    prompt: string,
    timeoutMs: number,
    signal: AbortSignal | undefined
  ): Promise<FactoryAgentTurnResult> {
    const rpc = new PiRpcProcess();
    let lastText: string | undefined;
    let usage: FactoryAgentTurnUsage | undefined;
    let failure: Error | undefined;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stopTree = (): void => {
      void rpc.terminate().catch(() => undefined);
    };

    const unsubscribe = rpc.subscribe((event) => {
      const type = typeof event.type === "string" ? event.type : "";
      if (type === "extension_ui_request") {
        failure ??= new Error(
          "Pi factory turn received an interaction request it cannot answer; the turn fails closed."
        );
        stopTree();
        return;
      }
      if (type === "message_update") {
        const update = event.assistantMessageEvent;
        if (
          update &&
          typeof update === "object" &&
          !Array.isArray(update) &&
          (update as JsonRecord).type === "text_end" &&
          typeof (update as JsonRecord).content === "string"
        ) {
          lastText = (update as JsonRecord).content as string;
        }
        return;
      }
      if (type === "message_end") {
        const message = event.message;
        if (message && typeof message === "object" && !Array.isArray(message)) {
          collectUsage((usage ??= {}), message as JsonRecord);
        }
      }
    });

    const onAbort = (): void => {
      aborted = true;
      stopTree();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        failure ??= new Error(`Pi factory turn timed out after ${timeoutMs} ms.`);
        stopTree();
        reject(failure);
      }, timeoutMs);
      timer.unref();
    });

    try {
      rpc.start(workspacePath, {
        agentDir: this.options.agentDir,
        ...(this.options.networkMode ? { networkMode: this.options.networkMode } : {})
      });

      assertSuccess(
        await rpc.send({
          type: "set_model",
          provider: KRIPL_PI_PROVIDER,
          modelId: this.options.localModel.modelId
        })
      );
      assertSuccess(await rpc.send({ type: "set_auto_retry", enabled: false }));

      const promptResponse = rpc.send({ type: "prompt", message: prompt });
      const response = await Promise.race([promptResponse, timeout]);
      assertSuccess(response);

      if (failure) throw failure;
      if (aborted) throw new Error("Factory agent turn was aborted.");
      if (lastText === undefined) {
        throw new Error("Pi factory turn produced no assistant response.");
      }

      let sessionId: string | undefined;
      try {
        const state = await rpc.send({ type: "get_state" });
        assertSuccess(state);
        const data = state.data;
        if (data && typeof data === "object" && !Array.isArray(data)) {
          const candidate = (data as JsonRecord).sessionId;
          if (typeof candidate === "string" && candidate) sessionId = candidate;
        }
      } catch {
        sessionId = undefined;
      }

      return { role, response: lastText, usage: usage ?? null, sessionId };
    } catch (error) {
      if (failure) throw failure;
      if (aborted) throw new Error("Factory agent turn was aborted.");
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      await rpc.terminate();
    }
  }
}