import type {
  AgentEvent,
  AgentEventListener,
  AgentInput,
  AgentInteractionResponse,
  AgentRuntime,
  AgentSessionInfo,
  AgentSessionSnapshot,
  AgentStartOptions,
  NetworkMode,
  PermissionPolicy,
  ToolBridgeConnection,
  Unsubscribe
} from "@kripl/core";
import { DEFAULT_PERMISSION_POLICY } from "@kripl/permissions";
import { writePiFactoryGate, type PiFactoryAccess } from "./pi-factory-gate.js";
import { normalizePiEvent } from "./pi-event-normalizer.js";
import {
  KRIPL_PI_PROVIDER,
  type PiLocalModelConfig,
  writePiLocalModelConfig
} from "./pi-local-config.js";
import { writePiBrowserTools } from "./pi-browser-tools.js";
import { writePiModelTuning } from "./pi-model-tuning.js";
import { writePiLocalCompatibility } from "./pi-local-compat.js";
import { writePiPermissionGate } from "./pi-permission-gate.js";
import { writePiTextToolBridge } from "./pi-text-tools.js";
import { writePiWebTools } from "./pi-web-tools.js";
import { LoopGuard, type LoopGuardOptions } from "./loop-guard.js";
import { PiRpcProcess } from "./rpc-process.js";
import { normalizePiSessionMessages } from "./pi-session-normalizer.js";

type JsonRecord = Record<string, unknown>;

export interface PiAgentRuntimeOptions {
  agentDir: string;
  sessionDir?: string;
  localModel: PiLocalModelConfig;
  /** Custom system prompt appended to the agent's base prompt every turn. */
  modelSystemPrompt?: string;
  networkMode?: NetworkMode;
  permissionPolicy?: PermissionPolicy;
  toolBridge?: ToolBridgeConnection;
  factoryAccess?: PiFactoryAccess;
  /** Loop protection for reasoning and tool calls. Pass false to disable. */
  loopGuard?: LoopGuardOptions | false;
}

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

function responseData(response: JsonRecord): JsonRecord {
  assertSuccess(response);
  if (!response.data || typeof response.data !== "object" || Array.isArray(response.data)) {
    throw new Error("Pi RPC response is missing data.");
  }
  return response.data as JsonRecord;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export class PiAgentRuntime implements AgentRuntime {
  readonly id = "agent:pi";

  private readonly rpc = new PiRpcProcess();
  private readonly listeners = new Set<AgentEventListener>();
  private unsubscribeRpc: Unsubscribe | undefined;
  private factoryDisposed = false;
  private readonly loopGuard: LoopGuard | undefined;

  constructor(private readonly options: PiAgentRuntimeOptions) {
    this.loopGuard = options.loopGuard === false ? undefined : new LoopGuard(options.loopGuard ?? {});
  }

  async start(options: AgentStartOptions): Promise<void> {
    if (this.factoryDisposed || (this.options.factoryAccess && options.sessionPath)) throw new Error("Factory requires a fresh runtime.");
    this.emit({ type: "agent.status", status: "starting" });

    try {
      const factoryAccess = this.options.factoryAccess;
      const networkMode = factoryAccess ? "offline" : this.options.networkMode ?? "online";
      const policy = this.options.permissionPolicy ?? DEFAULT_PERMISSION_POLICY;
      await Promise.all([
        writePiLocalModelConfig(this.options.agentDir, this.options.localModel),
        writePiLocalCompatibility(this.options.agentDir),
        writePiModelTuning(
          this.options.agentDir,
          this.options.modelSystemPrompt ? { systemPrompt: this.options.modelSystemPrompt } : {}
        ),
        ...(factoryAccess
          ? [writePiFactoryGate(this.options.agentDir, factoryAccess, policy)]
          : [writePiPermissionGate(this.options.agentDir, policy),
             writePiWebTools(this.options.agentDir, networkMode),
             writePiBrowserTools(this.options.agentDir),
             writePiTextToolBridge(this.options.agentDir)])
      ]);
      if (this.factoryDisposed) throw new Error("Factory runtime was disposed during startup.");

      this.loopGuard?.reset();
      this.unsubscribeRpc = this.rpc.subscribe((event) => this.handlePiEvent(event));

      const rpcOptions = {
        agentDir: this.options.agentDir,
        localModelServer: this.options.localModel.server ?? "lm-studio",
        ...(this.options.localModel.apiKey ? { localModelApiKey: this.options.localModel.apiKey } : {}),
        ...(this.options.sessionDir ? { sessionDir: this.options.sessionDir } : {}),
        ...(factoryAccess ? { factoryAccess: factoryAccess.access, networkMode: "offline" as const } : this.options.networkMode ? { networkMode: this.options.networkMode } : {}),
        ...(!factoryAccess && this.options.toolBridge ? { toolBridge: this.options.toolBridge } : {})
      };

      this.rpc.start(options.workspacePath, rpcOptions);

      if (options.sessionPath) {
        const response = await this.rpc.send({
          type: "switch_session",
          sessionPath: options.sessionPath
        });
        assertSuccess(response);
      }

      assertSuccess(
        await this.rpc.send({
          type: "set_model",
          provider: KRIPL_PI_PROVIDER,
          modelId: this.options.localModel.modelId
        })
      );

      assertSuccess(await this.rpc.send({ type: "set_auto_retry", enabled: false }));

      const state = await this.rpc.send({ type: "get_state" });
      assertSuccess(state);

      this.emit({ type: "agent.status", status: "ready" });
    } catch (error) {
      this.emit({
        type: "agent.status",
        status: "error",
        message: error instanceof Error ? error.message : String(error)
      });
      await this.rpc.dispose();
      throw error;
    }
  }

  /**
   * Apply new loop-guard options to a running agent without restarting it.
   * No-op when the agent was constructed with the guard disabled.
   */
  setLoopGuardOptions(options: LoopGuardOptions): void {
    this.loopGuard?.updateOptions(options);
  }

  async send(input: AgentInput): Promise<void> {
    const text = input.text.trim();
    if (!text) return;
    this.loopGuard?.resetTurn();
    // A real user message starts a fresh turn, re-arming the one-shot hard
    // break. The hard break's own correction prompt does NOT go through here,
    // so it cannot re-arm the break.
    this.loopGuard?.resetHardBreak();

    try {
      const response = await this.rpc.send({ type: "prompt", message: text });
      assertSuccess(response);
    } catch (error) {
      this.emit({
        type: "agent.status",
        status: "error",
        message: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  async setSessionName(name: string): Promise<void> {
    const response = await this.rpc.send({ type: "set_session_name", name });
    assertSuccess(response);
  }

  async stop(): Promise<void> {
    if (!this.rpc.running) return;
    this.emit({ type: "agent.status", status: "stopping" });

    const response = await this.rpc.send({ type: "abort" });
    assertSuccess(response);

    this.emit({ type: "agent.status", status: "ready" });
  }

  async respondToInteraction(response: AgentInteractionResponse): Promise<void> {
    if (!response.id) throw new Error("Agent interaction response id is required.");

    await this.rpc.sendOneWay({
      type: "extension_ui_response",
      id: response.id,
      ...(typeof response.confirmed === "boolean" ? { confirmed: response.confirmed } : {}),
      ...(typeof response.value === "string" ? { value: response.value } : {}),
      ...(response.cancelled === true ? { cancelled: true } : {})
    });
  }

  /** Metadata reads must not fetch/normalize an ever-growing transcript. */
  async getSessionInfo(): Promise<AgentSessionInfo> {
    const state = responseData(await this.rpc.send({ type: "get_state" }));
    const sessionId = optionalString(state.sessionId);
    if (!sessionId) {
      throw new Error("Pi session state is missing sessionId.");
    }

    const messageCount =
      typeof state.messageCount === "number" && Number.isFinite(state.messageCount)
        ? Math.max(0, Math.floor(state.messageCount))
        : 0;
    const sessionFile = optionalString(state.sessionFile);
    const sessionName = optionalString(state.sessionName);

    return {
      ...(sessionFile ? { sessionFile } : {}),
      sessionId,
      ...(sessionName ? { sessionName } : {}),
      messageCount
    };
  }

  async getSessionSnapshot(): Promise<AgentSessionSnapshot> {
    const [info, messagesResponse] = await Promise.all([
      this.getSessionInfo(),
      this.rpc.send({ type: "get_messages" })
    ]);
    const messagesData = responseData(messagesResponse);

    return {
      ...info,
      messages: normalizePiSessionMessages(messagesData.messages)
    };
  }

  subscribe(listener: AgentEventListener): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    if (this.options.factoryAccess) this.factoryDisposed = true;
    this.loopGuard?.reset();
    this.unsubscribeRpc?.();
    this.unsubscribeRpc = undefined;
    await this.rpc.dispose();
    this.emit({ type: "agent.status", status: "stopped" });
  }

  private handlePiEvent(event: JsonRecord): void {
    this.emit({ type: "agent.raw", source: "pi", payload: event });
    if (this.options.factoryAccess && event.type === "message_end" && event.message && typeof event.message === "object") {
      const message = event.message as JsonRecord;
      if (message.role === "assistant") {
        if (!message.usage) this.emit({ type: "agent.usage" });
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          this.emit({ type: "agent.status", status: "error", message: "Factory model turn did not complete." });
        }
      }
    }
    for (const normalized of normalizePiEvent(event)) {
      this.emit(normalized);
      this.applyLoopGuard(normalized);
    }
  }

  private applyLoopGuard(event: AgentEvent): void {
    const guard = this.loopGuard;
    if (!guard) return;

    let action;
    try {
      action = guard.feed(event);
    } catch {
      // The guard must never take the agent stream down.
      return;
    }
    if (!action) return;

    if (action.kind === "steer-correction") {
      this.emit({
        type: "agent.notification",
        level: "warning",
        message: `Loop guard: ${action.detail}. The agent was redirected and will continue.`
      });
      // Recoverable intervention: steer the agent out of the loop instead of
      // aborting the run (an abort would end the whole task).
      void this.rpc.send({ type: "steer", message: action.message }).catch(() => {});
      return;
    }

    if (action.kind === "hard-break") {
      this.emit({
        type: "agent.notification",
        level: "warning",
        message: `Loop guard: ${action.detail}. The agent was interrupted and will continue with a correction.`
      });
      // Hard break: abort the current run, then send the correction as a fresh
      // user prompt so the agent continues the task. The RPC abort already
      // waits for the run to go idle, so chaining the prompt is safe.
      void this.rpc
        .send({ type: "abort" })
        .then(() => this.rpc.send({ type: "prompt", message: action.message }))
        .catch(() => {});
      return;
    }

    this.emit({
      type: "agent.notification",
      level: "error",
      message: `Loop guard: ${action.detail}. Automatic interventions are paused for this turn.`
    });
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
