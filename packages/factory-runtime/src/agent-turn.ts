import type { AgentEvent, AgentInteractionRequest, FactoryAgentHost, FactoryModelProfile, FactoryRole, FactoryAgentActivity } from "@kripl/core";
import { roleInstruction } from "./role-contracts.js";

export interface FactoryTurnRequest {
  agentId: string;
  role: FactoryRole;
  model: FactoryModelProfile;
  workspacePath: string;
  prompt: string;
  additionalInstructions?: string;
  allowedPaths?: string[];
  timeoutMs: number;
  noTools?: boolean;
}

export interface FactoryTurnResult {
  status: "completed" | "blocked" | "failed";
  text: string;
  totalTokens: number | null;
  observedTokens?: number;
  terminated: boolean;
  reason?: string;
}

export type { FactoryAgentLaunch, FactoryAgentHost } from "@kripl/core";

const MAX_TEXT = 512 * 1024;

export class FactoryAgentTurnExecutor {
  private terminationUnconfirmed = false;

  constructor(private readonly host: FactoryAgentHost, private readonly observe?: (activity: FactoryAgentActivity | null, agentId: string) => void, private readonly confirm?: (request: AgentInteractionRequest, signal: AbortSignal) => Promise<boolean | null>, private readonly unattended = false) {}

  get hasUnconfirmedTermination(): boolean {
    return this.terminationUnconfirmed;
  }

  async run(request: FactoryTurnRequest): Promise<FactoryTurnResult> {
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > 30 * 60 * 1000) throw new Error("Invalid turn timeout");
    const startedAt = Date.now();
    let phase: FactoryAgentActivity["phase"] = "starting";
    let stage: NonNullable<FactoryAgentActivity["stage"]> = "waiting";
    let lastProgressAt = startedAt;
    let generatedChars = 0;
    let reportedTokens = 0;
    let responseTail = "";
    let lastPublished = 0;
    const tools = new Map<string, string>();
    const activity = (nextPhase: FactoryAgentActivity["phase"] = phase, force = true) => {
      phase = nextPhase;
      const now = Date.now();
      if (!force && now - lastPublished < 200) return;
      lastPublished = now;
      const currentTool = [...tools.values()].at(-1);
      this.observe?.({ agentId: request.agentId, role: request.role, modelId: request.model.id, phase, startedAt,
        lastProgressAt, stage, generatedChars, reportedTokens, responseTail, ...(currentTool ? { currentTool } : {}) }, request.agentId);
    };
    const progress = (nextStage: NonNullable<FactoryAgentActivity["stage"]>, force = false) => {
      stage = nextStage;
      lastProgressAt = Date.now();
      activity(phase, force);
    };
    activity("starting");
    const runtime = await this.host.create({
      agentId: request.agentId, role: request.role, model: structuredClone(request.model),
      systemInstruction: roleInstruction(request.role, request.additionalInstructions),
      access: request.noTools && (request.role === "director" || request.role === "judge" || request.role === "critic") ? "no-tools" : request.role === "worker" ? "worker" : "read-only",
      ...(request.allowedPaths ? { allowedPaths: [...request.allowedPaths] } : {})
    }).catch(error => { this.observe?.(null, request.agentId); throw error; });
    const interactions = new AbortController();
    let pendingInteraction = false;
    let started = false;
    let settled = false;
    let tokens = 0;
    let usageSeen = false;
    let invalidUsage = false;
    let finish!: (result: "completed" | "blocked" | "failed") => void;
    let status: FactoryTurnResult["status"] = "failed";
    let reason: string | undefined;
    let terminated = false;
    let text = "";
    const completion = new Promise<"completed" | "blocked" | "failed">(resolve => { finish = resolve; });
    const onEvent = (event: AgentEvent) => {
      if (settled) return;
      if (event.type === "agent.status") {
        if (event.status === "running") { started = true; lastProgressAt = Date.now(); activity("running"); }
        if (event.status === "ready" && started) finish("completed");
        if (event.status === "error" || event.status === "stopped") {
          reason = "Agent stopped before completion";
          finish("failed");
        }
      } else if (event.type === "agent.stream" && event.phase === "delta" && event.delta.length) {
        generatedChars += event.delta.length;
        if (event.channel === "text") responseTail = (responseTail + event.delta).slice(-16384);
        progress(event.channel === "thinking" ? "thinking" : "generating");
      } else if (event.type === "agent.tool") {
        if (event.phase === "started" || event.phase === "updated") {
          tools.set(event.callId, event.name.slice(0, 128));
          progress("tool", true);
        } else {
          tools.delete(event.callId);
          progress(tools.size ? "tool" : "waiting", true);
        }
      } else if (event.type === "agent.interaction") {
        progress("confirmation", true);
        if (this.unattended) {
          const request = event.request;
          void Promise.resolve().then(async () => {
            if (settled || interactions.signal.aborted) return;
            await runtime.respondToInteraction({ id: request.id, ...(request.kind === "confirm" ? { confirmed: false } : { cancelled: true }) });
            progress("waiting", true);
          }).catch(() => {
            if (!settled) { reason = "Automatic interaction resolution failed"; finish("blocked"); }
          });
          return;
        }
        if (!this.confirm || event.request.kind !== "confirm" || pendingInteraction) {
          reason = "Agent requires owner interaction";
          finish("blocked");
          return;
        }
        pendingInteraction = true;
        const request = event.request;
        const confirm = this.confirm;
        void Promise.resolve().then(() => confirm(request, interactions.signal)).then(async confirmed => {
          if (settled || interactions.signal.aborted) return;
          if (confirmed === null) {
            reason = "Owner interaction expired or cancelled";
            finish("blocked");
            return;
          }
          pendingInteraction = false;
          progress("waiting", true);
          await runtime.respondToInteraction({ id: request.id, confirmed });
        }).catch(() => {
          if (!settled) { reason = "Owner interaction failed"; finish("blocked"); }
        });
      } else if (event.type === "agent.usage") {
        if (typeof event.totalTokens !== "number" || !Number.isSafeInteger(event.totalTokens) || event.totalTokens <= 0 ||
            !Number.isSafeInteger(tokens + event.totalTokens)) invalidUsage = true;
        else { usageSeen = true; tokens += event.totalTokens; reportedTokens = tokens; }
        progress("waiting", true);
      }
    };
    const unsubscribe = runtime.subscribe(onEvent);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"failed">(resolve => {
      timer = setTimeout(() => { reason = "Agent turn timed out"; resolve("failed"); }, request.timeoutMs);
    });
    const operation = async (): Promise<"completed" | "blocked" | "failed"> => {
      await runtime.start({ workspacePath: request.workspacePath });
      if (settled) return "failed";
      const before = await runtime.getSessionSnapshot();
      if (settled) return "failed";
      if (before.messageCount !== 0 || before.messages.length !== 0) throw new Error("Factory requires a fresh agent session");
      await runtime.send({ text: request.prompt });
      if (settled) return "failed";
      const result = await completion;
      if (result !== "completed" || settled) return result;
      const snapshot = await runtime.getSessionSnapshot();
      if (settled) return "failed";
      const last = snapshot.messages.at(-1);
      if (!last || last.role !== "assistant" || last.isError || !last.text.trim() || last.text.length > MAX_TEXT) {
        reason = "Missing or invalid final assistant response";
        return "failed";
      }
      text = last.text;
      return "completed";
    };
    try {
      status = await Promise.race([operation(), timeout]);
    } catch {
      reason = "Agent runtime operation failed";
      status = "failed";
    } finally {
      settled = true;
      interactions.abort();
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
      activity("disposing");
      try {
        await runtime.dispose();
        terminated = true;
      } catch {
        this.terminationUnconfirmed = true;
        status = "failed";
        reason = "Agent termination not confirmed";
      } finally {
        this.observe?.(null, request.agentId);
      }
    }
    const totalTokens = status === "completed" && usageSeen && !invalidUsage ? tokens : null;
    return {
      status, text, totalTokens, ...(totalTokens === null && usageSeen ? { observedTokens: tokens } : {}), terminated,
      ...(reason ? { reason } : {})
    };
  }
}
