import { randomUUID } from "node:crypto";

import { StaleSequenceError } from "./store.ts";
import type { FactorySqliteStore } from "./store.ts";
import type { GitWorkspaceHost } from "./git-workspace.ts";
import type { GateRunner } from "./gate.ts";
import type { RoleName } from "./types.ts";
import type { FactoryEvent } from "./journal.ts";
import { deriveAcceptancePhase, nextIntegrationStep, parseJudgeReview } from "./coordinator.ts";
import type { AcceptancePhase, IntegrationStep, JudgeReviewInput } from "./coordinator.ts";

export class FactoryCoordinatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryCoordinatorError";
  }
}

export interface AgentTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface AgentTurnRequest {
  role: RoleName;
  worktreePath: string;
  prompt: string;
  writeScope: readonly string[];
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface AgentTurnResult {
  role: RoleName;
  turnSessionId: string | null;
  response: string;
  usage: AgentTurnUsage | null;
}

export interface AgentTurnHost {
  runTurn(request: AgentTurnRequest): Promise<AgentTurnResult>;
  dispose(): Promise<void>;
}

export type ExecutionControlRequest = "pause" | "resume" | "stop";

export type BoundaryDecision = "continue" | "pause" | "stop";

export interface ExecutionSnapshot {
  executionId: string;
  control: "run" | "paused" | "stopped";
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FactoryCoordinatorError(`${label} must be a non-empty string`);
  }
  return value;
}

function controlToState(request: ExecutionControlRequest): ExecutionSnapshot["control"] {
  switch (request) {
    case "pause":
      return "paused";
    case "stop":
      return "stopped";
    case "resume":
      return "run";
  }
}

export class FactoryCoordinator {
  private readonly store: FactorySqliteStore;
  private readonly workspace: GitWorkspaceHost;
  private readonly gate: GateRunner;
  private readonly agentHost: AgentTurnHost;
  private readonly derivePhase: typeof deriveAcceptancePhase;
  private readonly parseReview: typeof parseJudgeReview;
  private readonly integrationStep: typeof nextIntegrationStep;
  private activeExecution: ExecutionSnapshot | null = null;

  constructor(store: FactorySqliteStore, workspace: GitWorkspaceHost, gate: GateRunner, agentHost: AgentTurnHost) {
    if (!store) {
      throw new FactoryCoordinatorError("the coordinator requires the durable store");
    }
    if (!workspace) {
      throw new FactoryCoordinatorError("the coordinator requires the Git workspace host");
    }
    if (!gate) {
      throw new FactoryCoordinatorError("the coordinator requires the approved gate runner");
    }
    if (!agentHost || typeof agentHost.runTurn !== "function" || typeof agentHost.dispose !== "function") {
      throw new FactoryCoordinatorError("the coordinator requires a generic agent-turn host");
    }
    this.store = store;
    this.workspace = workspace;
    this.gate = gate;
    this.agentHost = agentHost;
    this.derivePhase = deriveAcceptancePhase;
    this.parseReview = parseJudgeReview;
    this.integrationStep = nextIntegrationStep;
  }

  get activeExecutionId(): string | null {
    return this.activeExecution === null ? null : this.activeExecution.executionId;
  }

  startExecution(executionId?: string | undefined): ExecutionSnapshot {
    if (this.activeExecution !== null) {
      throw new FactoryCoordinatorError(
        `execution "${this.activeExecution.executionId}" is still active; only a single execution may run at a time`
      );
    }
    const resolved = executionId === undefined ? randomUUID() : requireNonEmptyString(executionId, "execution id");
    const snapshot: ExecutionSnapshot = { executionId: resolved, control: "run" };
    this.activeExecution = snapshot;
    return { ...snapshot };
  }

  endExecution(executionId: string): void {
    this.matchExecution(executionId);
    this.activeExecution = null;
  }

  requestControl(executionId: string, request: ExecutionControlRequest): ExecutionSnapshot {
    if (request !== "pause" && request !== "resume" && request !== "stop") {
      throw new FactoryCoordinatorError(`unknown execution control request "${String(request)}"`);
    }
    const execution = this.matchExecution(executionId);
    const updated: ExecutionSnapshot = { executionId: execution.executionId, control: controlToState(request) };
    this.activeExecution = updated;
    return { ...updated };
  }

  observeBoundary(executionId: string): BoundaryDecision {
    const execution = this.matchExecution(executionId);
    if (execution.control === "stopped") {
      return "stop";
    }
    if (execution.control === "paused") {
      return "pause";
    }
    return "continue";
  }

  private matchExecution(executionId: string): ExecutionSnapshot {
    requireNonEmptyString(executionId, "execution id");
    const execution = this.activeExecution;
    if (execution === null) {
      throw new FactoryCoordinatorError("no execution is active for this coordinator");
    }
    if (execution.executionId !== executionId) {
      throw new FactoryCoordinatorError(
        `execution "${executionId}" does not match the active execution "${execution.executionId}"`
      );
    }
    return { ...execution };
  }

  private assertSequence(runId: string, expectedSequence: number): number {
    requireNonEmptyString(runId, "run id");
    if (!Number.isInteger(expectedSequence) || expectedSequence < 0) {
      throw new FactoryCoordinatorError("expectedSequence must be a non-negative integer");
    }
    const current = this.store.sequence(runId);
    if (current !== expectedSequence) {
      throw new StaleSequenceError(current);
    }
    return current;
  }

  private appendJournal(runId: string, events: readonly FactoryEvent[], expectedSequence: number): number {
    this.assertSequence(runId, expectedSequence);
    return this.store.append(runId, events, expectedSequence);
  }

  acceptancePhase(runId: string, taskId: string): AcceptancePhase {
    return this.derivePhase(this.store.state(runId), taskId);
  }

  judgeReview(input: unknown): JudgeReviewInput {
    return this.parseReview(input);
  }

  pendingIntegration(runId: string, taskId: string): IntegrationStep | null {
    return this.integrationStep(this.store.state(runId), taskId);
  }
}