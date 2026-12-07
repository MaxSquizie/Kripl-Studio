import { randomUUID } from "node:crypto";

import { StaleSequenceError } from "./store.ts";
import type { FactorySqliteStore } from "./store.ts";
import type { AttemptWorkspace, GitWorkspaceHost, SealedCandidate } from "./git-workspace.ts";
import type { GateRunner } from "./gate.ts";
import type { EvidenceRecord, RoleName } from "./types.ts";
import { DEFAULT_WORKER_ID, DEFAULT_WORKER_NAME } from "./types.ts";
import type { FabricRunConfig, TaskNode, TaskState, TaskStatus } from "./types.ts";
import type { FactoryEvent, FabricState } from "./journal.ts";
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
  modelId?: string | undefined;
}

export interface DispatchWorker {
  id: string;
  name: string;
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

export interface TaskStepResult {
  runId: string;
  executionId: string;
  taskId: string;
  attemptId: string;
  attemptNo: number;
  sequence: number;
  phase: AcceptancePhase;
  taskStatus: TaskStatus;
  workerId: string;
  workerName: string;
}

export interface TaskIntegrationResult {
  runId: string;
  executionId: string;
  taskId: string;
  attemptId: string;
  targetRevision: string;
  previousRevision: string;
  observedRevision: string;
  sequence: number;
}

export interface OwnerAcceptanceRecord {
  runId: string;
  executionId: string;
  taskId: string;
  attemptId: string;
  revision: string;
  sequence: number;
}

export type ContinuousStopReason =
  | "completed"
  | "paused"
  | "stopped"
  | "bound_reached"
  | "task_failed"
  | "unavailable_verification"
  | "acceptance_hold"
  | "blocked";

export interface ContinuousRunResult {
  runId: string;
  executionId: string;
  stopReason: ContinuousStopReason;
  detail: string | null;
  stoppedTaskId: string | null;
  stepsExecuted: number;
  steps: readonly TaskStepResult[];
  sequence: number;
}

const NO_PREVIOUS_REVISION = "0".repeat(40);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function knownTokenTotal(usage: AgentTurnUsage | null | undefined): number | null {
  if (usage === null || usage === undefined) {
    return null;
  }
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  if (
    typeof input !== "number" ||
    typeof output !== "number" ||
    !Number.isInteger(input) ||
    !Number.isInteger(output) ||
    input < 0 ||
    output < 0
  ) {
    return null;
  }
  return input + output;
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

export interface OwnerPlanRevisionProposal {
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
  private pendingControl: ExecutionControlRequest | null = null;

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
    this.pendingControl = null;
    return { ...snapshot };
  }

  endExecution(executionId: string): void {
    this.matchExecution(executionId);
    this.activeExecution = null;
    this.pendingControl = null;
  }

  requestControl(executionId: string, request: ExecutionControlRequest): ExecutionSnapshot {
    if (request !== "pause" && request !== "resume" && request !== "stop") {
      throw new FactoryCoordinatorError(`unknown execution control request "${String(request)}"`);
    }
    const execution = this.matchExecution(executionId);
    this.pendingControl = request;
    return { ...execution };
  }

  applyPendingControl(executionId: string): BoundaryDecision {
    const execution = this.matchExecution(executionId);
    if (this.pendingControl !== null && this.activeExecution !== null) {
      const pending = this.pendingControl;
      this.pendingControl = null;
      this.activeExecution = { executionId: execution.executionId, control: controlToState(pending) };
    }
    return this.boundaryDecision(executionId);
  }

  observeBoundary(executionId: string): BoundaryDecision {
    return this.applyPendingControl(executionId);
  }

  private boundaryDecision(executionId: string): BoundaryDecision {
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

  proposeOwnerPlanRevision(
    executionId: string,
    runId: string,
    plan: unknown,
    expectedSequence: number
  ): OwnerPlanRevisionProposal {
    this.matchExecution(executionId);
    requireNonEmptyString(runId, "run id");
    const state = this.store.state(runId);
    if (state.config === null) {
      throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
    }
    if (Object.keys(state.tasks).length === 0) {
      throw new FactoryCoordinatorError(
        `run "${runId}" carries no plan yet; submitOwnerPlan remains the once-only initial plan submission`
      );
    }
    if (state.replanProposal !== null) {
      throw new FactoryCoordinatorError(`run "${runId}" has a pending plan revision proposal`);
    }
    const tasks = this.parsePlan(plan);
    const knownCheckIds = new Set(state.checks.map((check) => check.id));
    const proposedIds = new Set<string>();
    for (const task of tasks) {
      if (proposedIds.has(task.id)) {
        throw new DomainValidationError(`duplicate plan revision task id "${task.id}"`);
      }
      proposedIds.add(task.id);
      const existing = state.tasks[task.id];
      if (existing !== undefined) {
        const hasCandidate = Object.values(state.candidates).some((candidate) => candidate.taskId === task.id);
        if (
          existing.status !== "queued" ||
          existing.attemptCount > 0 ||
          existing.currentAttemptId !== null ||
          existing.lastAttemptId !== null ||
          hasCandidate
        ) {
          throw new DomainValidationError(
            `plan revision cannot change task "${task.id}"; attempted task IDs and contracts are immutable`
          );
        }
      }
      validateTaskNode(task, knownCheckIds);
    }
    const replacements = new Map(tasks.map((task) => [task.id, task]));
    const merged = Object.values(state.tasks)
      .map((taskState) => replacements.get(taskState.node.id) ?? taskState.node)
      .concat(tasks.filter((task) => state.tasks[task.id] === undefined));
    validateDependencyGraph(merged);
    const sequence = this.appendJournal(runId, [{ kind: "replan_proposed", tasks }], expectedSequence);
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

  recordOwnerAcceptance(executionId: string, runId: string, taskId: string, expectedSequence: number): OwnerAcceptanceRecord {
    const execution = this.matchExecution(executionId);
    requireNonEmptyString(runId, "run id");
    requireNonEmptyString(taskId, "task id");
    const entry = this.store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryCoordinatorError(`unknown run "${runId}"`);
    }
    if (entry.interrupted) {
      throw new FactoryCoordinatorError(
        `run "${runId}" is flagged interrupted and requires explicit host recovery before acceptance`
      );
    }
    this.assertSequence(runId, expectedSequence);
    const state = this.store.state(runId);
    if (state.config === null) {
      throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
    }
    const task = state.tasks[taskId];
    if (task === undefined) {
      throw new FactoryCoordinatorError(`unknown task "${taskId}"`);
    }
    const attemptId = task.currentAttemptId;
    if (attemptId === null) {
      throw new FactoryCoordinatorError(
        `task "${taskId}" has no active attempt; owner acceptance binds only to the current attempt`
      );
    }
    const candidate = state.candidates[attemptId];
    if (candidate === undefined) {
      throw new FactoryCoordinatorError(
        `attempt "${attemptId}" has no sealed candidate; owner acceptance binds only to a sealed revision`
      );
    }
    const sequence = this.appendJournal(
      runId,
      [{ kind: "owner_acceptance_recorded", taskId, attemptId, revision: candidate.revision }],
      expectedSequence
    );
    return { runId, executionId: execution.executionId, taskId, attemptId, revision: candidate.revision, sequence };
  }

  async runStep(
    executionId: string,
    runId: string,
    taskId: string | null,
    expectedSequence: number
  ): Promise<TaskStepResult> {
    const execution = this.matchExecution(executionId);
    const decision = this.observeBoundary(executionId);
    if (decision !== "continue") {
      throw new FactoryCoordinatorError(
        `execution "${executionId}" is ${decision}; a new step cannot start at this boundary`
      );
    }
    requireNonEmptyString(runId, "run id");
    const entry = this.store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryCoordinatorError(`unknown run "${runId}"`);
    }
    if (entry.interrupted) {
      throw new FactoryCoordinatorError(
        `run "${runId}" is flagged interrupted and requires explicit host recovery before new work`
      );
    }
    this.assertSequence(runId, expectedSequence);
    const state = this.store.state(runId);
    if (state.config === null) {
      throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
    }
    if (state.replanProposal !== null) {
      throw new FactoryCoordinatorError(`dispatch is blocked while a plan revision proposal is pending`);
    }
    if (this.store.listPendingIntents(runId).length > 0) {
      throw new FactoryCoordinatorError(
        `an integration intent is pending for run "${runId}" until it is reconciled`
      );
    }
    const uncertain = this.store.listReservations(runId).find((record) => record.status === "uncertain");
    if (uncertain !== undefined) {
      throw new FactoryCoordinatorError(
        `reservation "${uncertain.attemptId}" is uncertain and blocks new work until reconciled`
      );
    }
    const workerRole = state.roles.find((role) => role.role === "worker");
    const judgeRole = state.roles.find((role) => role.role === "judge");
    if (workerRole === undefined) {
      throw new FactoryCoordinatorError(`run "${runId}" has no worker role configuration`);
    }
    if (judgeRole === undefined) {
      throw new FactoryCoordinatorError(`run "${runId}" has no judge role configuration`);
    }
    const task = this.selectStepTask(state, taskId);
    const dispatchWorker = this.resolveDispatchWorker(state, task);
    const dispatchProfile = state.workers[dispatchWorker.id];
    const selectedTaskId = task.node.id;
    const attemptNo = task.attemptCount + 1;
    const attemptId = `${selectedTaskId}#${attemptNo}`;
    let sequence = this.appendJournal(
      runId,
      [{ kind: "attempt_started", taskId: selectedTaskId, attemptId, attemptNo }],
      expectedSequence
    );

    let attempt: AttemptWorkspace;
    try {
      attempt = await this.workspace.beginAttempt(selectedTaskId, attemptId);
    } catch (error) {
      const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
      sequence = this.appendJournal(
        runId,
        [
          {
            kind: "task_failed",
            taskId: selectedTaskId,
            attemptId,
            attemptNo,
            reason: `attempt workspace could not be created: ${errorMessage(error)}`
          }
        ],
        sequence
      );
      return this.stepResult(
        runId,
        execution.executionId,
        selectedTaskId,
        attemptId,
        attemptNo,
        phase,
        sequence,
        dispatchWorker
      );
    }

    try {
      this.store.reserveTokens(
        runId,
        selectedTaskId,
        attemptId,
        workerRole.maxTokensPerTurn + judgeRole.maxTokensPerTurn
      );
    } catch (error) {
      const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
      sequence = this.appendJournal(
        runId,
        [
          {
            kind: "task_failed",
            taskId: selectedTaskId,
            attemptId,
            attemptNo,
            reason: `token reservation failed: ${errorMessage(error)}`
          }
        ],
        sequence
      );
      return this.stepResult(
        runId,
        execution.executionId,
        selectedTaskId,
        attemptId,
        attemptNo,
        phase,
        sequence,
        dispatchWorker
      );
    }

    let workerTurn: AgentTurnResult;
    try {
      workerTurn = await this.agentHost.runTurn({
        role: "worker",
        worktreePath: attempt.worktreePath,
        prompt: this.workerPrompt(state, task, dispatchWorker),
        writeScope: [...task.node.writeScope],
        timeoutMs: workerRole.timeoutMs,
        ...(dispatchProfile === undefined ? {} : { modelId: dispatchProfile.modelId })
      });
    } catch (error) {
      this.store.markReservationUncertain(runId, attemptId);
      throw new FactoryCoordinatorError(
        `worker turn for attempt "${attemptId}" did not confirm completion; reservation "${attemptId}" is uncertain and blocks new work until reconciled: ${errorMessage(error)}`
      );
    }
    const workerTokens = knownTokenTotal(workerTurn.usage);
    if (workerTokens === null) {
      this.store.markReservationUncertain(runId, attemptId);
      throw new FactoryCoordinatorError(
        `worker turn for attempt "${attemptId}" reported unknown usage; reservation "${attemptId}" is uncertain and blocks new work until authoritative reconciliation`
      );
    }

    let sealed: SealedCandidate;
    try {
      sealed = await this.workspace.sealAttempt(attempt, task.node.writeScope);
    } catch (error) {
      this.store.settleReservation(runId, attemptId, workerTokens);
      sequence = this.store.sequence(runId);
      const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
      sequence = this.appendJournal(
        runId,
        [
          {
            kind: "task_failed",
            taskId: selectedTaskId,
            attemptId,
            attemptNo,
            reason: `candidate sealing failed: ${errorMessage(error)}`
          }
        ],
        sequence
      );
      return this.stepResult(
        runId,
        execution.executionId,
        selectedTaskId,
        attemptId,
        attemptNo,
        phase,
        sequence,
        dispatchWorker
      );
    }
    sequence = this.appendJournal(
      runId,
      [
        {
          kind: "candidate_sealed",
          taskId: selectedTaskId,
          attemptId,
          revision: sealed.revision,
          files: sealed.files,
          ...(dispatchProfile === undefined ? {} : { workerId: dispatchProfile.id })
        }
      ],
      sequence
    );

    const commandCheckIds = task.node.checkIds.filter((checkId) =>
      state.checks.some((check) => check.id === checkId && check.kind === "command")
    );
    const gateResults =
      commandCheckIds.length === 0
        ? []
        : await this.gate.runAll(
            commandCheckIds.map((checkId) => ({
              taskId: selectedTaskId,
              attemptId,
              checkId,
              revision: sealed.revision
            }))
          );
    if (gateResults.length > 0) {
      sequence = this.appendJournal(
        runId,
        gateResults.map((result) => ({
          kind: "evidence_recorded" as const,
          taskId: selectedTaskId,
          attemptId,
          checkId: result.checkId,
          revision: result.revision,
          outcome: result.outcome
        })),
        sequence
      );
    }
    const failedChecks = gateResults.filter((result) => result.outcome === "failed");
    const unavailableChecks = gateResults.filter((result) => result.outcome === "unavailable");
    if (failedChecks.length > 0) {
      this.store.settleReservation(runId, attemptId, workerTokens);
      sequence = this.store.sequence(runId);
      const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
      sequence = this.appendJournal(
        runId,
        [
          {
            kind: "task_failed",
            taskId: selectedTaskId,
            attemptId,
            attemptNo,
            reason: `approved checks failed: ${failedChecks.map((result) => `"${result.checkId}"`).join(", ")}`
          }
        ],
        sequence
      );
      return this.stepResult(
        runId,
        execution.executionId,
        selectedTaskId,
        attemptId,
        attemptNo,
        phase,
        sequence,
        dispatchWorker
      );
    }
    if (unavailableChecks.length > 0) {
      this.store.settleReservation(runId, attemptId, workerTokens);
      sequence = this.store.sequence(runId);
      const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
      return this.stepResult(
        runId,
        execution.executionId,
        selectedTaskId,
        attemptId,
        attemptNo,
        phase,
        sequence,
        dispatchWorker
      );
    }

    let judgeTurn: AgentTurnResult;
    try {
      judgeTurn = await this.agentHost.runTurn({
        role: "judge",
        worktreePath: attempt.worktreePath,
        prompt: this.judgePrompt(state, task, sealed.files),
        writeScope: [],
        timeoutMs: judgeRole.timeoutMs
      });
    } catch (error) {
      this.store.markReservationUncertain(runId, attemptId);
      throw new FactoryCoordinatorError(
        `judge turn for attempt "${attemptId}" did not confirm completion; reservation "${attemptId}" is uncertain and blocks new work until reconciled: ${errorMessage(error)}`
      );
    }
    const judgeTokens = knownTokenTotal(judgeTurn.usage);
    if (judgeTokens === null) {
      this.store.markReservationUncertain(runId, attemptId);
      throw new FactoryCoordinatorError(
        `judge turn for attempt "${attemptId}" reported unknown usage; reservation "${attemptId}" is uncertain and blocks new work until authoritative reconciliation`
      );
    }
    this.store.settleReservation(runId, attemptId, workerTokens + judgeTokens);
    sequence = this.store.sequence(runId);

    let review: JudgeReviewInput;
    try {
      review = this.parseReview(JSON.parse(judgeTurn.response));
    } catch (error) {
      const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
      sequence = this.appendJournal(
        runId,
        [
          {
            kind: "task_failed",
            taskId: selectedTaskId,
            attemptId,
            attemptNo,
            reason: `judge review is invalid: ${errorMessage(error)}`
          }
        ],
        sequence
      );
      return this.stepResult(
        runId,
        execution.executionId,
        selectedTaskId,
        attemptId,
        attemptNo,
        phase,
        sequence,
        dispatchWorker
      );
    }
    sequence = this.appendJournal(
      runId,
      [
        {
          kind: "judge_reviewed",
          taskId: selectedTaskId,
          attemptId,
          revision: sealed.revision,
          verdict: review.verdict,
          findings: review.findings
        }
      ],
      sequence
    );
    if (review.verdict === "reject") {
      const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
      sequence = this.appendJournal(
        runId,
        [
          {
            kind: "task_failed",
            taskId: selectedTaskId,
            attemptId,
            attemptNo,
            reason:
              review.findings.length > 0
                ? `judge rejected the candidate: ${review.findings.join("; ")}`
                : "judge rejected the candidate"
          }
        ],
        sequence
      );
      return this.stepResult(
        runId,
        execution.executionId,
        selectedTaskId,
        attemptId,
        attemptNo,
        phase,
        sequence,
        dispatchWorker
      );
    }
    const phase = this.derivePhase(this.store.state(runId), selectedTaskId);
    return this.stepResult(
      runId,
      execution.executionId,
      selectedTaskId,
      attemptId,
      attemptNo,
      phase,
      sequence,
      dispatchWorker
    );
  }

  async integrateStep(
    executionId: string,
    runId: string,
    taskId: string,
    expectedSequence: number
  ): Promise<TaskIntegrationResult> {
    const execution = this.matchExecution(executionId);
    const decision = this.observeBoundary(executionId);
    if (decision !== "continue") {
      throw new FactoryCoordinatorError(
        `execution "${executionId}" is ${decision}; integration cannot start at this boundary`
      );
    }
    requireNonEmptyString(runId, "run id");
    requireNonEmptyString(taskId, "task id");
    const entry = this.store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryCoordinatorError(`unknown run "${runId}"`);
    }
    if (entry.interrupted) {
      throw new FactoryCoordinatorError(
        `run "${runId}" is flagged interrupted and requires explicit host recovery before integration`
      );
    }
    this.assertSequence(runId, expectedSequence);
    const state = this.store.state(runId);
    if (state.config === null) {
      throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
    }
    if (state.replanProposal !== null) {
      throw new FactoryCoordinatorError(`integration is blocked while a plan revision proposal is pending`);
    }
    if (this.store.listPendingIntents(runId).length > 0) {
      throw new FactoryCoordinatorError(
        `an integration intent is pending for run "${runId}" until it is reconciled`
      );
    }
    const uncertain = this.store.listReservations(runId).find((record) => record.status === "uncertain");
    if (uncertain !== undefined) {
      throw new FactoryCoordinatorError(
        `reservation "${uncertain.attemptId}" is uncertain and blocks new work until reconciled`
      );
    }
    const step = this.integrationStep(state, taskId);
    if (step === null) {
      throw new FactoryCoordinatorError(
        `task "${taskId}" is not integration-ready; only an in-progress attempt at integration_ready with a journaled intent-free state can integrate`
      );
    }
    const task = state.tasks[step.taskId];
    if (task === undefined) {
      throw new FactoryCoordinatorError(`unknown task "${step.taskId}"`);
    }

    const observedBefore = await this.workspace.resultRevision();
    const previousRevision = observedBefore ?? NO_PREVIOUS_REVISION;
    const preparation = await this.workspace.prepareIntegration(step.candidateRevision);
    if (preparation.kind === "conflict") {
      throw new FactoryCoordinatorError(
        `integration of task "${step.taskId}" conflicts with the current result ref at ${preparation.conflicts.join(", ")}; no intent was recorded and the candidate is not promoted`
      );
    }
    const targetRevision = preparation.revision;

    this.store.recordIntegrationIntent(
      runId,
      { taskId: step.taskId, attemptId: step.attemptId, candidateRevision: targetRevision, previousRevision },
      expectedSequence
    );

    const commandCheckIds = task.node.checkIds.filter((checkId) => {
      const check = state.checks.find((definition) => definition.id === checkId);
      return check !== undefined && check.kind === "command";
    });
    let evidence: EvidenceRecord[] = [];
    if (commandCheckIds.length > 0) {
      if (targetRevision === step.candidateRevision) {
        evidence = state.evidence.filter(
          (record) =>
            record.attemptId === step.attemptId &&
            record.outcome === "passed" &&
            commandCheckIds.includes(record.checkId)
        );
        const covered = commandCheckIds.every((checkId) =>
          evidence.some((record) => record.checkId === checkId)
        );
        if (!covered) {
          throw new FactoryCoordinatorError(
            `task "${step.taskId}" lacks passed command evidence on the integration revision; the intent remains pending for explicit host reconciliation`
          );
        }
      } else {
        const results = await this.gate.runAll(
          commandCheckIds.map((checkId) => ({
            taskId: step.taskId,
            attemptId: step.attemptId,
            checkId,
            revision: targetRevision
          }))
        );
        const blocking = results.filter((result) => result.outcome !== "passed");
        if (blocking.length > 0) {
          throw new FactoryCoordinatorError(
            `integration verification of task "${step.taskId}" on the integrated revision "${targetRevision}" is not passed: ${blocking
              .map((result) => `"${result.checkId}" ${result.outcome}`)
              .join(", ")}; the intent remains pending for explicit host reconciliation`
          );
        }
        evidence = results;
      }
    }

    try {
      await this.workspace.promote(targetRevision, observedBefore, evidence);
    } catch (error) {
      throw new FactoryCoordinatorError(
        `promotion of task "${step.taskId}" to "${targetRevision}" failed; the integration intent remains pending and dispatch stays blocked until explicit host reconciliation: ${errorMessage(error)}`
      );
    }

    const observedRevision = await this.workspace.resultRevision();
    if (observedRevision === null) {
      throw new FactoryCoordinatorError(
        `the result ref could not be observed after promoting task "${step.taskId}"; the integration intent remains pending for explicit host reconciliation`
      );
    }
    this.store.observeIntegrationRef(runId, step.taskId, observedRevision);
    const reconciliation = this.store.reconcileIntegration(runId, step.taskId);
    if (reconciliation !== "integrated") {
      throw new FactoryCoordinatorError(
        `integration of task "${step.taskId}" is held: the observed ref "${observedRevision}" did not advance to the integrated revision "${targetRevision}"; dispatch stays blocked until explicit host reconciliation`
      );
    }
    return {
      runId,
      executionId: execution.executionId,
      taskId: step.taskId,
      attemptId: step.attemptId,
      targetRevision,
      previousRevision,
      observedRevision,
      sequence: this.store.sequence(runId)
    };
  }

  async runContinuous(
    executionId: string,
    runId: string,
    stepBound?: number | undefined
  ): Promise<ContinuousRunResult> {
    this.matchExecution(executionId);
    requireNonEmptyString(runId, "run id");
    if (stepBound !== undefined && (!Number.isInteger(stepBound) || stepBound <= 0)) {
      throw new FactoryCoordinatorError("step bound must be a positive integer");
    }
    const entry = this.store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryCoordinatorError(`unknown run "${runId}"`);
    }
    if (entry.interrupted) {
      throw new FactoryCoordinatorError(
        `run "${runId}" is flagged interrupted and requires explicit host recovery before new work`
      );
    }
    const initialState = this.store.state(runId);
    if (initialState.config === null) {
      throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
    }
    const bound = Math.min(stepBound ?? initialState.config.maxSteps, initialState.config.maxSteps);
    const steps: TaskStepResult[] = [];
    const finish = (
      stopReason: ContinuousStopReason,
      detail: string | null,
      stoppedTaskId: string | null
    ): ContinuousRunResult => ({
      runId,
      executionId,
      stopReason,
      detail,
      stoppedTaskId,
      stepsExecuted: steps.length,
      steps,
      sequence: this.store.sequence(runId)
    });
    for (let stepNo = 0; stepNo < bound; stepNo += 1) {
      const decision = this.observeBoundary(executionId);
      if (decision === "pause") {
        return finish("paused", null, null);
      }
      if (decision === "stop") {
        return finish("stopped", null, null);
      }
      const state = this.store.state(runId);
      if (state.replanProposal !== null) {
        return finish("blocked", "a plan revision proposal is pending until the owner accepts or discards it", null);
      }
      if (this.store.listPendingIntents(runId).length > 0) {
        return finish("blocked", "an integration intent is pending until it is reconciled", null);
      }
      const uncertain = this.store.listReservations(runId).find((record) => record.status === "uncertain");
      if (uncertain !== undefined) {
        return finish(
          "blocked",
          `reservation "${uncertain.attemptId}" is uncertain and blocks new work until reconciled`,
          uncertain.taskId
        );
      }
      const unsettled = Object.values(state.tasks).find(
        (candidate) =>
          candidate.status === "in_progress" && this.derivePhase(state, candidate.node.id) === "integration_ready"
      );
      if (unsettled !== undefined) {
        try {
          await this.integrateStep(executionId, runId, unsettled.node.id, this.store.sequence(runId));
        } catch (error) {
          if (error instanceof FactoryCoordinatorError) {
            return finish("blocked", error.message, unsettled.node.id);
          }
          throw error;
        }
        continue;
      }
      let task: TaskState;
      try {
        task = this.selectStepTask(state, null);
      } catch {
        const tasks = Object.values(state.tasks);
        const failed = tasks.find((candidate) => candidate.status === "failed");
        if (failed !== undefined) {
          return finish("task_failed", `task "${failed.node.id}" exhausted its bounded attempts`, failed.node.id);
        }
        const unresolved = tasks.find(
          (candidate) => candidate.status === "in_progress" || candidate.status === "integrating"
        );
        if (unresolved !== undefined) {
          return finish("blocked", `task "${unresolved.node.id}" is "${unresolved.status}" and unsettled`, unresolved.node.id);
        }
        return finish("completed", null, null);
      }
      let step: TaskStepResult;
      try {
        step = await this.runStep(executionId, runId, task.node.id, this.store.sequence(runId));
      } catch (error) {
        if (error instanceof FactoryCoordinatorError) {
          return finish("blocked", error.message, task.node.id);
        }
        throw error;
      }
      steps.push(step);
      if (step.phase === "acceptance_hold") {
        return finish(
          "acceptance_hold",
          `task "${step.taskId}" holds for explicit owner acceptance before integration`,
          step.taskId
        );
      }
      if (step.phase === "integration_ready") {
        try {
          await this.integrateStep(executionId, runId, step.taskId, this.store.sequence(runId));
        } catch (error) {
          if (error instanceof FactoryCoordinatorError) {
            return finish("blocked", error.message, step.taskId);
          }
          throw error;
        }
        continue;
      }
      if (step.taskStatus === "in_progress") {
        return finish(
          "unavailable_verification",
          `verification of task "${step.taskId}" is unavailable and the run does not continue past unavailable proof`,
          step.taskId
        );
      }
      return finish(
        "task_failed",
        `attempt "${step.attemptId}" of task "${step.taskId}" did not reach integration`,
        step.taskId
      );
    }
    return finish("bound_reached", null, null);
  }

  private stepResult(
    runId: string,
    executionId: string,
    taskId: string,
    attemptId: string,
    attemptNo: number,
    phase: AcceptancePhase,
    sequence: number,
    worker: DispatchWorker
  ): TaskStepResult {
    const task = this.store.state(runId).tasks[taskId];
    return {
      runId,
      executionId,
      taskId,
      attemptId,
      attemptNo,
      sequence,
      phase,
      taskStatus: task === undefined ? "failed" : task.status,
      workerId: worker.id,
      workerName: worker.name
    };
  }

  private resolveDispatchWorker(state: FabricState, task: TaskState): DispatchWorker {
    const assigned = state.assignments[task.node.id];
    if (assigned !== undefined) {
      const profile = state.workers[assigned];
      if (profile === undefined || profile.role !== "worker") {
        throw new FactoryCoordinatorError(
          `worker assignment "${assigned}" of task "${task.node.id}" does not resolve to a worker profile; dispatch is blocked without substituting an identity`
        );
      }
      return { id: profile.id, name: profile.name };
    }
    for (let attemptNo = task.attemptCount; attemptNo >= 1; attemptNo -= 1) {
      const candidate = state.candidates[`${task.node.id}#${attemptNo}`];
      if (candidate === undefined) {
        continue;
      }
      if (candidate.workerId === DEFAULT_WORKER_ID) {
        return { id: DEFAULT_WORKER_ID, name: DEFAULT_WORKER_NAME };
      }
      const prior = state.workers[candidate.workerId];
      if (prior === undefined || prior.role !== "worker") {
        throw new FactoryCoordinatorError(
          `worker "${candidate.workerId}" attributed to a prior attempt of task "${task.node.id}" is unresolvable; dispatch is blocked without substituting an identity`
        );
      }
      return { id: prior.id, name: prior.name };
    }
    const attributions = new Map<string, number>();
    attributions.set(DEFAULT_WORKER_ID, 0);
    for (const profile of Object.values(state.workers)) {
      if (profile.role === "worker") {
        attributions.set(profile.id, 0);
      }
    }
    for (const candidate of Object.values(state.candidates)) {
      const count = attributions.get(candidate.workerId);
      if (count !== undefined) {
        attributions.set(candidate.workerId, count + 1);
      }
    }
    let selected = DEFAULT_WORKER_ID;
    let selectedCount = Number.POSITIVE_INFINITY;
    for (const id of [...attributions.keys()].sort()) {
      const count = attributions.get(id) ?? 0;
      if (count < selectedCount) {
        selected = id;
        selectedCount = count;
      }
    }
    if (selected === DEFAULT_WORKER_ID) {
      return { id: DEFAULT_WORKER_ID, name: DEFAULT_WORKER_NAME };
    }
    const profile = state.workers[selected];
    if (profile === undefined || profile.role !== "worker") {
      throw new FactoryCoordinatorError(
        `rotated worker "${selected}" for task "${task.node.id}" does not resolve to a worker profile; dispatch is blocked without substituting an identity`
      );
    }
    return { id: profile.id, name: profile.name };
  }

  private selectStepTask(state: FabricState, taskId: string | null): TaskState {
    if (taskId !== null) {
      const task = state.tasks[taskId];
      if (task === undefined) {
        throw new FactoryCoordinatorError(`unknown task "${taskId}"`);
      }
      if (task.status !== "queued") {
        throw new FactoryCoordinatorError(`task "${task.node.id}" is "${task.status}" and not dispatchable`);
      }
      return task;
    }
    for (const task of Object.values(state.tasks)) {
      if (task.status !== "queued") {
        continue;
      }
      if (task.node.dependsOn.some((dependency) => state.tasks[dependency]?.status !== "integrated")) {
        continue;
      }
      return task;
    }
    throw new FactoryCoordinatorError("no queued task with integrated dependencies is dispatchable");
  }

  private rejectionFeedback(state: FabricState, taskId: string): string[] {
    const feedback: string[] = [];
    for (const [attemptId, candidate] of Object.entries(state.candidates)) {
      if (candidate.taskId !== taskId) {
        continue;
      }
      const parts: string[] = [];
      for (const record of state.evidence) {
        if (record.attemptId === attemptId && record.outcome !== "passed") {
          parts.push(`check "${record.checkId}" outcome "${record.outcome}"`);
        }
      }
      const review = state.reviews[attemptId];
      if (review !== undefined && review.verdict === "reject") {
        parts.push(
          review.findings.length > 0
            ? `judge findings: ${review.findings.join("; ")}`
            : "judge rejected the candidate"
        );
      }
      if (parts.length > 0) {
        feedback.push(`attempt "${attemptId}": ${parts.join("; ")}`);
      }
    }
    return feedback;
  }

  private checkDescriptions(state: FabricState, task: TaskState): string {
    return task.node.checkIds
      .map((checkId) => {
        const check = state.checks.find((definition) => definition.id === checkId);
        return check === undefined ? checkId : `"${check.id}" (${check.kind}): ${check.description}`;
      })
      .join("; ");
  }

  private workerPrompt(state: FabricState, task: TaskState, worker: DispatchWorker): string {
    const lines = [
      `Objective: ${state.config === null ? "" : state.config.objective}`,
      `Task "${task.node.id}": ${task.node.title}`,
      `Instruction: ${task.node.instruction}`,
      `Write scope: ${task.node.writeScope.join(", ")}`,
      `Verification criteria: ${this.checkDescriptions(state, task)}`
    ];
    const profile = state.workers[worker.id];
    if (profile !== undefined && profile.instructions !== null && profile.instructions.trim().length > 0) {
      lines.push(`Worker specialization for "${profile.name}": ${profile.instructions}`);
    }
    const feedback = this.rejectionFeedback(state, task.node.id);
    if (feedback.length > 0) {
      lines.push("Rejection feedback from earlier attempts:");
      for (const line of feedback) {
        lines.push(`- ${line}`);
      }
    }
    return lines.join("\n");
  }

  private judgePrompt(state: FabricState, task: TaskState, files: readonly string[]): string {
    return [
      `Objective: ${state.config === null ? "" : state.config.objective}`,
      `Task "${task.node.id}": ${task.node.title}`,
      `Instruction: ${task.node.instruction}`,
      `Sealed candidate files: ${files.join(", ")}`,
      `Verification criteria: ${this.checkDescriptions(state, task)}`,
      'Review the sealed candidate independently and respond with strict JSON only: {"role":"judge","verdict":"accept"|"reject","findings":[string]}.'
    ].join("\n");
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