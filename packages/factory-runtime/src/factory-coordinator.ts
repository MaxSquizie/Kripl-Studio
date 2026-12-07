import { randomUUID } from "node:crypto";

import { StaleSequenceError } from "./store.ts";
import type { FactorySqliteStore } from "./store.ts";
import type { GitWorkspaceHost } from "./git-workspace.ts";
import type { GateRunner } from "./gate.ts";
import type { RoleName } from "./types.ts";
import type { FabricRunConfig, TaskNode } from "./types.ts";
import type { FactoryEvent } from "./journal.ts";
import { DomainValidationError, validateDependencyGraph, validateTaskNode } from "./graph.ts";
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

export type PlanningMode = "autonomous" | "plan-first" | "strict-plan";

const PLANNING_MODES = new Set<string>(["autonomous", "plan-first", "strict-plan"]);

const PLAN_INPUT_KEYS = new Set(["role", "tasks"]);

const PLAN_TASK_KEYS = new Set(["id", "title", "instruction", "writeScope", "dependsOn", "checkIds", "maxAttempts"]);

const MAX_PLAN_TASKS = 256;

const MAX_PLAN_LIST_ENTRIES = 256;

const MAX_PLAN_TEXT_LENGTH = 65_536;

export interface PlanningInitiation {
  runId: string;
  executionId: string;
  mode: PlanningMode;
  sequence: number;
}

export interface OwnerPlanSubmission {
  runId: string;
  executionId: string;
  taskIds: string[];
  sequence: number;
}

export interface PlanRevisionAcceptance {
  runId: string;
  executionId: string;
  acceptedTaskIds: string[];
  sequence: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requirePlanText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_PLAN_TEXT_LENGTH) {
    throw new DomainValidationError(`${label} must be a non-empty bounded string`);
  }
  return value;
}

function requirePlanStringList(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_PLAN_LIST_ENTRIES ||
    value.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.length > MAX_PLAN_TEXT_LENGTH)
  ) {
    throw new DomainValidationError(`${label} must be a bounded array of non-empty strings`);
  }
  return [...(value as string[])];
}

function requirePlanPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new DomainValidationError(`${label} must be a positive integer`);
  }
  return value;
}

function parsePlanTask(value: unknown, index: number): TaskNode {
  if (!isRecord(value)) {
    throw new DomainValidationError(`plan task at index ${index} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!PLAN_TASK_KEYS.has(key)) {
      throw new DomainValidationError(`plan task at index ${index} must not contain the field "${key}"`);
    }
  }
  for (const key of PLAN_TASK_KEYS) {
    if (!(key in value)) {
      throw new DomainValidationError(`plan task at index ${index} is missing the field "${key}"`);
    }
  }
  const task: TaskNode = {
    id: requirePlanText(value["id"], `plan task at index ${index} id`),
    title: requirePlanText(value["title"], `plan task at index ${index} title`),
    instruction: requirePlanText(value["instruction"], `plan task at index ${index} instruction`),
    writeScope: requirePlanStringList(value["writeScope"], `plan task at index ${index} writeScope`),
    dependsOn: requirePlanStringList(value["dependsOn"], `plan task at index ${index} dependsOn`),
    checkIds: requirePlanStringList(value["checkIds"], `plan task at index ${index} checkIds`),
    maxAttempts: requirePlanPositiveInteger(value["maxAttempts"], `plan task at index ${index} maxAttempts`)
  };
  return task;
}

export function parsePlanSubmission(input: unknown): TaskNode[] {
  if (!isRecord(input)) {
    throw new DomainValidationError("plan submission must be a JSON object");
  }
  for (const key of Object.keys(input)) {
    if (!PLAN_INPUT_KEYS.has(key)) {
      throw new DomainValidationError(`plan submission must not contain the field "${key}"`);
    }
  }
  if (input["role"] !== "director") {
    throw new DomainValidationError("plan submission role must be pinned to \"director\"");
  }
  const tasks = input["tasks"];
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > MAX_PLAN_TASKS) {
    throw new DomainValidationError(`plan submission tasks must be a non-empty array of at most ${MAX_PLAN_TASKS} tasks`);
  }
  return tasks.map((task, index) => parsePlanTask(task, index));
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
  private readonly parsePlan: typeof parsePlanSubmission;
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
    this.parsePlan = parsePlanSubmission;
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

  initiatePlanning(executionId: string, runId: string, mode: PlanningMode, expectedSequence: number): PlanningInitiation {
    if (!PLANNING_MODES.has(mode)) {
      throw new FactoryCoordinatorError(`unknown planning mode "${String(mode)}"`);
    }
    this.matchExecution(executionId);
    requireNonEmptyString(runId, "run id");
    const state = this.store.state(runId);
    if (state.config !== null) {
      throw new FactoryCoordinatorError(`planning is already initiated for run "${runId}"`);
    }
    if (Object.keys(state.tasks).length > 0 || state.replanProposal !== null) {
      throw new FactoryCoordinatorError(`run "${runId}" is not a fresh planning slate`);
    }
    const binding = this.store.getRunBinding(runId);
    const entry = this.store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryCoordinatorError(`unknown run "${runId}"`);
    }
    const config: FabricRunConfig = {
      id: runId,
      name: entry.name,
      objective: entry.objective,
      totalTokenBudget: entry.totalTokenBudget,
      maxSteps: entry.maxSteps
    };
    const sequence = this.appendJournal(
      runId,
      [{ kind: "run_created", config, roles: binding.roles, checks: binding.checks }],
      expectedSequence
    );
    this.store.markRunCreated(runId);
    return { runId, executionId, mode, sequence };
  }

  submitOwnerPlan(executionId: string, runId: string, plan: unknown, expectedSequence: number): OwnerPlanSubmission {
    this.matchExecution(executionId);
    requireNonEmptyString(runId, "run id");
    const state = this.store.state(runId);
    if (state.config === null) {
      throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
    }
    if (Object.keys(state.tasks).length > 0) {
      throw new FactoryCoordinatorError(`run "${runId}" already carries a plan and accepts the owner plan only once`);
    }
    if (state.replanProposal !== null) {
      throw new FactoryCoordinatorError(`run "${runId}" has a pending plan revision proposal`);
    }
    const tasks = this.parsePlan(plan);
    const knownCheckIds = new Set(state.checks.map((check) => check.id));
    for (const task of tasks) {
      validateTaskNode(task, knownCheckIds);
    }
    validateDependencyGraph(tasks);
    const sequence = this.appendJournal(runId, [{ kind: "tasks_added", tasks }], expectedSequence);
    return { runId, executionId, taskIds: tasks.map((task) => task.id), sequence };
  }

  acceptOwnerPlanRevision(executionId: string, runId: string, expectedSequence: number): PlanRevisionAcceptance {
    this.matchExecution(executionId);
    requireNonEmptyString(runId, "run id");
    const state = this.store.state(runId);
    if (state.config === null) {
      throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
    }
    const proposal = state.replanProposal;
    if (proposal === null) {
      throw new FactoryCoordinatorError(`no plan revision is pending for run "${runId}"`);
    }
    const sequence = this.appendJournal(runId, [{ kind: "replan_accepted" }], expectedSequence);
    return { runId, executionId, acceptedTaskIds: proposal.map((task) => task.id), sequence };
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