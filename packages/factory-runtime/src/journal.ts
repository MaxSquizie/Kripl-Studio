import type {
  CandidateRevision,
  CheckDefinition,
  EvidenceOutcome,
  EvidenceRecord,
  FabricRunConfig,
  IntegrationIntent,
  JudgeReview,
  JudgeVerdict,
  OwnerAcceptance,
  RoleSettings,
  TaskNode,
  TaskState
} from "./types.ts";
import {
  DomainValidationError,
  isNormalizedRelativePath,
  validateCheckDefinition,
  validateDependencyGraph,
  validateJudgeReviewFields,
  validateRoleSettings,
  validateTaskNode
} from "./graph.ts";

export class FactoryJournalError extends DomainValidationError {
  constructor(message: string) {
    super(message);
    this.name = "FactoryJournalError";
  }
}

export interface FabricState {
  config: FabricRunConfig | null;
  roles: RoleSettings[];
  checks: CheckDefinition[];
  tasks: Record<string, TaskState>;
  candidates: Record<string, CandidateRevision>;
  intents: Record<string, IntegrationIntent>;
  evidence: EvidenceRecord[];
  acceptances: Record<string, OwnerAcceptance>;
  reviews: Record<string, JudgeReview>;
  replanProposal: TaskNode[] | null;
  tokenUsage: number;
  tokenOverrun: number;
}

export type FactoryEvent =
  | { kind: "run_created"; config: FabricRunConfig; roles: RoleSettings[]; checks: CheckDefinition[] }
  | { kind: "tasks_added"; tasks: TaskNode[] }
  | { kind: "tasks_revised"; tasks: TaskNode[] }
  | { kind: "replan_proposed"; tasks: TaskNode[] }
  | { kind: "replan_accepted" }
  | { kind: "replan_discarded" }
  | { kind: "attempt_started"; taskId: string; attemptId: string; attemptNo: number }
  | { kind: "candidate_sealed"; taskId: string; attemptId: string; revision: string; files: string[] }
  | {
      kind: "evidence_recorded";
      taskId: string;
      attemptId: string;
      checkId: string;
      revision: string;
      outcome: EvidenceOutcome;
    }
  | { kind: "owner_acceptance_recorded"; taskId: string; attemptId: string; revision: string }
  | {
      kind: "judge_reviewed";
      taskId: string;
      attemptId: string;
      revision: string;
      verdict: JudgeVerdict;
      findings: string[];
    }
  | { kind: "integration_intent_recorded"; intent: IntegrationIntent }
  | { kind: "integration_completed"; taskId: string; attemptId: string; revision: string }
  | { kind: "task_failed"; taskId: string; attemptId: string; attemptNo: number; reason: string }
  | { kind: "token_usage_recorded"; taskId: string; attemptId: string; tokens: number }
  | { kind: "token_overrun_recorded"; taskId: string; attemptId: string; tokens: number; overrun: number };

export function emptyFabricState(): FabricState {
  return {
    config: null,
    roles: [],
    checks: [],
    tasks: {},
    candidates: {},
    intents: {},
    evidence: [],
    acceptances: {},
    reviews: {},
    replanProposal: null,
    tokenUsage: 0,
    tokenOverrun: 0
  };
}

function canonicalAttemptId(taskId: string, attemptNo: number): string {
  return `${taskId}#${attemptNo}`;
}

function requireRun(state: FabricState): FabricRunConfig {
  if (state.config === null) {
    throw new FactoryJournalError("run has not been created");
  }
  return state.config;
}

function requireTask(state: FabricState, taskId: string): TaskState {
  const task = state.tasks[taskId];
  if (!task) {
    throw new FactoryJournalError(`unknown task "${taskId}"`);
  }
  return task;
}

function assertCurrentAttempt(task: TaskState, attemptId: string): void {
  if (task.currentAttemptId !== attemptId) {
    throw new FactoryJournalError(
      `attempt "${attemptId}" is fenced for task "${task.node.id}" (current attempt: ${task.currentAttemptId ?? "none"})`
    );
  }
}

function assertKnownAttempt(task: TaskState, attemptId: string): void {
  if (attemptId !== task.currentAttemptId && attemptId !== task.lastAttemptId) {
    throw new FactoryJournalError(
      `attempt "${attemptId}" is fenced for task "${task.node.id}" (current attempt: ${task.currentAttemptId ?? "none"})`
    );
  }
}

function applyRunCreated(state: FabricState, event: Extract<FactoryEvent, { kind: "run_created" }>): void {
  if (state.config !== null) {
    throw new FactoryJournalError("run is already created");
  }
  const config = event.config;
  if (typeof config.id !== "string" || config.id.trim().length === 0) {
    throw new FactoryJournalError("run config id must be a non-empty string");
  }
  if (typeof config.name !== "string" || config.name.trim().length === 0) {
    throw new FactoryJournalError("run config name must be a non-empty string");
  }
  if (typeof config.objective !== "string" || config.objective.trim().length === 0) {
    throw new FactoryJournalError("run config objective must be a non-empty string");
  }
  if (!Number.isInteger(config.totalTokenBudget) || config.totalTokenBudget <= 0) {
    throw new FactoryJournalError("run config totalTokenBudget must be a positive integer");
  }
  if (!Number.isInteger(config.maxSteps) || config.maxSteps <= 0) {
    throw new FactoryJournalError("run config maxSteps must be a positive integer");
  }
  if (!Array.isArray(event.roles) || event.roles.length === 0) {
    throw new FactoryJournalError("run requires at least one role");
  }
  const seenRoles = new Set<string>();
  for (const role of event.roles) {
    if (seenRoles.has(role.role)) {
      throw new FactoryJournalError(`duplicate role "${role.role}"`);
    }
    seenRoles.add(role.role);
    try {
      validateRoleSettings(role);
    } catch (error) {
      throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
    }
  }
  const seenChecks = new Set<string>();
  for (const check of event.checks) {
    if (seenChecks.has(check.id)) {
      throw new FactoryJournalError(`duplicate check id "${check.id}"`);
    }
    seenChecks.add(check.id);
    try {
      validateCheckDefinition(check);
    } catch (error) {
      throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
    }
  }
  state.config = config;
  state.roles = [...event.roles];
  state.checks = [...event.checks];
}

function applyTasksAdded(state: FabricState, event: Extract<FactoryEvent, { kind: "tasks_added" }>): void {
  requireRun(state);
  if (!Array.isArray(event.tasks) || event.tasks.length === 0) {
    throw new FactoryJournalError("tasks_added requires at least one task");
  }
  const knownCheckIds = new Set(state.checks.map((check) => check.id));
  for (const task of event.tasks) {
    try {
      validateTaskNode(task, knownCheckIds);
    } catch (error) {
      throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
    }
  }
  const existing = Object.values(state.tasks).map((taskState) => taskState.node);
  try {
    validateDependencyGraph([...existing, ...event.tasks]);
  } catch (error) {
    throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
  }
  for (const task of event.tasks) {
    if (state.tasks[task.id]) {
      throw new FactoryJournalError(`task "${task.id}" already exists`);
    }
    state.tasks[task.id] = {
      node: task,
      status: "queued",
      attemptCount: 0,
      currentAttemptId: null,
      lastAttemptId: null
    };
  }
}

function applyTasksRevised(state: FabricState, event: Extract<FactoryEvent, { kind: "tasks_revised" }>): void {
  requireRun(state);
  if (!Array.isArray(event.tasks) || event.tasks.length === 0) {
    throw new FactoryJournalError("tasks_revised requires at least one task");
  }
  const knownCheckIds = new Set(state.checks.map((check) => check.id));
  const revisedIds = new Set<string>();
  for (const task of event.tasks) {
    if (revisedIds.has(task.id)) {
      throw new FactoryJournalError(`duplicate revised task id "${task.id}"`);
    }
    revisedIds.add(task.id);
    const taskState = state.tasks[task.id];
    if (!taskState) {
      throw new FactoryJournalError(`unknown task "${task.id}"`);
    }
    if (taskState.attemptCount > 0 || taskState.currentAttemptId !== null || taskState.lastAttemptId !== null) {
      throw new FactoryJournalError(`attempted task contract "${task.id}" is immutable`);
    }
    if (taskState.status !== "queued") {
      throw new FactoryJournalError(`only queued tasks can be revised, task "${task.id}" is "${taskState.status}"`);
    }
    try {
      validateTaskNode(task, knownCheckIds);
    } catch (error) {
      throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
    }
  }
  const replacements = new Map(event.tasks.map((task) => [task.id, task]));
  const merged = Object.values(state.tasks).map(
    (taskState) => replacements.get(taskState.node.id) ?? taskState.node
  );
  try {
    validateDependencyGraph(merged);
  } catch (error) {
    throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
  }
  for (const task of event.tasks) {
    state.tasks[task.id]!.node = task;
  }
}

function assertNeverStarted(state: FabricState, taskId: string): void {
  const taskState = state.tasks[taskId];
  if (!taskState) {
    return;
  }
  if (taskState.attemptCount > 0 || taskState.currentAttemptId !== null || taskState.lastAttemptId !== null) {
    throw new FactoryJournalError(`attempted task contract "${taskId}" is immutable`);
  }
  if (taskState.status !== "queued") {
    throw new FactoryJournalError(
      `only queued tasks can be revised, task "${taskId}" is "${taskState.status}"`
    );
  }
}

function validateReplanTasks(
  state: FabricState,
  event: Extract<FactoryEvent, { kind: "replan_proposed" }>,
  requireNoPending = true
): void {
  requireRun(state);
  if (requireNoPending && state.replanProposal !== null) {
    throw new FactoryJournalError("a replan proposal is already pending");
  }
  if (!Array.isArray(event.tasks)) {
    throw new FactoryJournalError("replan_proposed requires a task list");
  }
  const knownCheckIds = new Set(state.checks.map((check) => check.id));
  const proposedIds = new Set<string>();
  for (const task of event.tasks) {
    if (proposedIds.has(task.id)) {
      throw new FactoryJournalError(`duplicate replan task id "${task.id}"`);
    }
    proposedIds.add(task.id);
    assertNeverStarted(state, task.id);
    try {
      validateTaskNode(task, knownCheckIds);
    } catch (error) {
      throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
    }
  }
  const replacements = new Map(event.tasks.map((task) => [task.id, task]));
  const merged = Object.values(state.tasks)
    .map((taskState) => replacements.get(taskState.node.id) ?? taskState.node)
    .concat(event.tasks.filter((task) => !state.tasks[task.id]));
  try {
    validateDependencyGraph(merged);
  } catch (error) {
    throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
  }
}

function applyReplanProposed(state: FabricState, event: Extract<FactoryEvent, { kind: "replan_proposed" }>): void {
  validateReplanTasks(state, event);
  state.replanProposal = event.tasks.map((task) => structuredClone(task));
}

function applyReplanAccepted(state: FabricState): void {
  const proposal = state.replanProposal;
  if (proposal === null) {
    throw new FactoryJournalError("no replan proposal is pending");
  }
  validateReplanTasks(state, { kind: "replan_proposed", tasks: proposal }, false);
  for (const task of proposal) {
    const taskState = state.tasks[task.id];
    if (taskState) {
      taskState.node = structuredClone(task);
    } else {
      state.tasks[task.id] = {
        node: structuredClone(task),
        status: "queued",
        attemptCount: 0,
        currentAttemptId: null,
        lastAttemptId: null
      };
    }
  }
  state.replanProposal = null;
}

function applyReplanDiscarded(state: FabricState): void {
  if (state.replanProposal === null) {
    throw new FactoryJournalError("no replan proposal is pending");
  }
  state.replanProposal = null;
}

export function proposeReplan(state: FabricState): FactoryEvent | null {
  if (state.replanProposal !== null) {
    return null;
  }
  const exhausted = Object.values(state.tasks).some(
    (taskState) => taskState.status === "failed" && taskState.attemptCount === taskState.node.maxAttempts
  );
  if (!exhausted) {
    return null;
  }
  return { kind: "replan_proposed", tasks: [] };
}

function applyAttemptStarted(state: FabricState, event: Extract<FactoryEvent, { kind: "attempt_started" }>): void {
  requireRun(state);
  if (state.replanProposal !== null) {
    throw new FactoryJournalError("dispatch is blocked while a replan proposal is pending");
  }
  const task = requireTask(state, event.taskId);
  if (event.attemptNo !== task.attemptCount + 1) {
    throw new FactoryJournalError(
      `attempt number for "${task.node.id}" must be ${task.attemptCount + 1}, got ${event.attemptNo}`
    );
  }
  if (event.attemptNo > task.node.maxAttempts) {
    throw new FactoryJournalError(`attempt number for "${task.node.id}" exceeds its bounded attempt limit`);
  }
  if (event.attemptId !== canonicalAttemptId(task.node.id, event.attemptNo)) {
    throw new FactoryJournalError(`invalid attempt id "${event.attemptId}" for task "${task.node.id}"`);
  }
  if (task.status !== "queued") {
    throw new FactoryJournalError(
      `task "${task.node.id}" is "${task.status}" and not dispatchable`
    );
  }
  for (const dependency of task.node.dependsOn) {
    const dependencyState = state.tasks[dependency];
    if (!dependencyState || dependencyState.status !== "integrated") {
      throw new FactoryJournalError(
        `task "${task.node.id}" dependency "${dependency}" is not integrated`
      );
    }
  }
  task.attemptCount = event.attemptNo;
  task.currentAttemptId = event.attemptId;
  task.status = "in_progress";
}

function applyCandidateSealed(state: FabricState, event: Extract<FactoryEvent, { kind: "candidate_sealed" }>): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  assertCurrentAttempt(task, event.attemptId);
  if (state.candidates[event.attemptId]) {
    throw new FactoryJournalError(`candidate for attempt "${event.attemptId}" is already sealed`);
  }
  if (typeof event.revision !== "string" || event.revision.trim().length === 0) {
    throw new FactoryJournalError("candidate revision must be a non-empty string");
  }
  if (!Array.isArray(event.files) || event.files.length === 0) {
    throw new FactoryJournalError("candidate requires at least one file");
  }
  if (event.files.some((file) => !isNormalizedRelativePath(file))) {
    throw new FactoryJournalError("candidate file list must contain normalized relative paths");
  }
  const candidate: CandidateRevision = {
    taskId: task.node.id,
    attemptId: event.attemptId,
    revision: event.revision,
    files: [...event.files]
  };
  state.candidates[event.attemptId] = candidate;
}

function applyEvidenceRecorded(state: FabricState, event: Extract<FactoryEvent, { kind: "evidence_recorded" }>): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  assertKnownAttempt(task, event.attemptId);
  const candidate = state.candidates[event.attemptId];
  if (!candidate) {
    throw new FactoryJournalError(`no candidate sealed for attempt "${event.attemptId}"`);
  }
  if (event.revision !== candidate.revision) {
    throw new FactoryJournalError(`evidence revision does not match the sealed candidate for "${event.attemptId}"`);
  }
  if (!state.checks.some((check) => check.id === event.checkId)) {
    throw new FactoryJournalError(`unknown check id "${event.checkId}"`);
  }
  if (event.outcome !== "passed" && event.outcome !== "failed" && event.outcome !== "unavailable") {
    throw new FactoryJournalError(`unknown evidence outcome "${event.outcome}"`);
  }
  if (
    state.evidence.some((record) => record.attemptId === event.attemptId && record.checkId === event.checkId)
  ) {
    throw new FactoryJournalError(`duplicate evidence for check "${event.checkId}" on attempt "${event.attemptId}"`);
  }
  state.evidence.push({
    taskId: task.node.id,
    attemptId: event.attemptId,
    checkId: event.checkId,
    revision: event.revision,
    outcome: event.outcome
  });
}

function applyOwnerAcceptanceRecorded(
  state: FabricState,
  event: Extract<FactoryEvent, { kind: "owner_acceptance_recorded" }>
): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  assertCurrentAttempt(task, event.attemptId);
  const candidate = state.candidates[event.attemptId];
  if (!candidate || candidate.revision !== event.revision) {
    throw new FactoryJournalError(
      `owner acceptance revision does not match the sealed candidate for attempt "${event.attemptId}"`
    );
  }
  for (const record of state.evidence) {
    if (record.attemptId === event.attemptId && record.outcome !== "passed") {
      throw new FactoryJournalError(
        `evidence for check "${record.checkId}" on attempt "${event.attemptId}" is "${record.outcome}" and blocks acceptance`
      );
    }
  }
  for (const checkId of task.node.checkIds) {
    const check = state.checks.find((definition) => definition.id === checkId);
    if (!check || check.kind !== "command") {
      continue;
    }
    const passed = state.evidence.some(
      (record) =>
        record.attemptId === event.attemptId &&
        record.checkId === checkId &&
        record.revision === event.revision &&
        record.outcome === "passed"
    );
    if (!passed) {
      throw new FactoryJournalError(
        `missing passed evidence for check "${checkId}" on attempt "${event.attemptId}"`
      );
    }
  }
  state.acceptances[event.attemptId] = {
    taskId: task.node.id,
    attemptId: event.attemptId,
    revision: event.revision
  };
}

function applyJudgeReviewed(state: FabricState, event: Extract<FactoryEvent, { kind: "judge_reviewed" }>): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  assertCurrentAttempt(task, event.attemptId);
  const candidate = state.candidates[event.attemptId];
  if (!candidate) {
    throw new FactoryJournalError(`no candidate sealed for attempt "${event.attemptId}"`);
  }
  if (event.revision !== candidate.revision) {
    throw new FactoryJournalError(`judge review revision does not match the sealed candidate for "${event.attemptId}"`);
  }
  try {
    validateJudgeReviewFields(event.verdict, event.findings);
  } catch (error) {
    throw new FactoryJournalError(error instanceof Error ? error.message : String(error));
  }
  if (state.reviews[event.attemptId]) {
    throw new FactoryJournalError(`attempt "${event.attemptId}" has already been judge reviewed`);
  }
  state.reviews[event.attemptId] = {
    taskId: task.node.id,
    attemptId: event.attemptId,
    revision: event.revision,
    verdict: event.verdict,
    findings: [...event.findings]
  };
}

function applyIntegrationIntentRecorded(
  state: FabricState,
  event: Extract<FactoryEvent, { kind: "integration_intent_recorded" }>
): void {
  requireRun(state);
  const intent = event.intent;
  const task = requireTask(state, intent.taskId);
  if (task.status !== "in_progress") {
    throw new FactoryJournalError(`task "${task.node.id}" is "${task.status}" and cannot start integration`);
  }
  assertCurrentAttempt(task, intent.attemptId);
  if (state.intents[task.node.id]) {
    throw new FactoryJournalError(`a competing integration intent is already pending for "${task.node.id}"`);
  }
  const candidate = state.candidates[intent.attemptId];
  if (!candidate || candidate.revision !== intent.candidateRevision) {
    throw new FactoryJournalError(`integration intent revision does not match a sealed candidate for "${intent.taskId}"`);
  }
  if (typeof intent.previousRevision !== "string" || intent.previousRevision.trim().length === 0) {
    throw new FactoryJournalError("integration intent requires a non-empty previousRevision");
  }
  for (const record of state.evidence) {
    if (record.attemptId === intent.attemptId && record.outcome !== "passed") {
      throw new FactoryJournalError(
        `evidence for check "${record.checkId}" on attempt "${intent.attemptId}" is "${record.outcome}" and blocks integration`
      );
    }
  }
  for (const checkId of task.node.checkIds) {
    const check = state.checks.find((definition) => definition.id === checkId);
    if (!check) {
      continue;
    }
    if (check.kind === "manual") {
      const recorded = state.acceptances[intent.attemptId];
      if (!recorded || recorded.taskId !== task.node.id || recorded.revision !== candidate.revision) {
        throw new FactoryJournalError(
          `missing owner acceptance for manual check "${checkId}" on task "${task.node.id}"`
        );
      }
      continue;
    }
    const passed = state.evidence.some(
      (record) => record.attemptId === intent.attemptId && record.checkId === checkId && record.outcome === "passed"
    );
    if (!passed) {
      throw new FactoryJournalError(`missing passed evidence for check "${checkId}" on task "${task.node.id}"`);
    }
  }
  state.intents[task.node.id] = {
    taskId: task.node.id,
    attemptId: intent.attemptId,
    candidateRevision: intent.candidateRevision,
    previousRevision: intent.previousRevision
  };
  task.status = "integrating";
}

function applyIntegrationCompleted(
  state: FabricState,
  event: Extract<FactoryEvent, { kind: "integration_completed" }>
): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  const intent = state.intents[event.taskId];
  if (!intent) {
    throw new FactoryJournalError(`no integration intent pending for "${event.taskId}"`);
  }
  if (task.status !== "integrating") {
    throw new FactoryJournalError(`task "${event.taskId}" is "${task.status}" and cannot complete integration`);
  }
  if (intent.attemptId !== event.attemptId || intent.candidateRevision !== event.revision) {
    throw new FactoryJournalError(`integration completion does not match the pending intent for "${event.taskId}"`);
  }
  task.status = "integrated";
  task.currentAttemptId = null;
  task.lastAttemptId = event.attemptId;
  delete state.intents[event.taskId];
}

function applyTaskFailed(state: FabricState, event: Extract<FactoryEvent, { kind: "task_failed" }>): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  assertCurrentAttempt(task, event.attemptId);
  if (event.attemptNo !== task.attemptCount) {
    throw new FactoryJournalError(
      `task_failed attempt number ${event.attemptNo} does not match current attempt ${task.attemptCount} of "${task.node.id}"`
    );
  }
  if (typeof event.reason !== "string" || event.reason.trim().length === 0) {
    throw new FactoryJournalError("task_failed requires a non-empty reason");
  }
  delete state.intents[task.node.id];
  task.currentAttemptId = null;
  task.lastAttemptId = event.attemptId;
  task.status = event.attemptNo < task.node.maxAttempts ? "queued" : "failed";
}

function applyTokenUsageRecorded(state: FabricState, event: Extract<FactoryEvent, { kind: "token_usage_recorded" }>): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  assertKnownAttempt(task, event.attemptId);
  if (!Number.isInteger(event.tokens) || event.tokens < 0) {
    throw new FactoryJournalError("token usage must be a non-negative integer");
  }
  if (state.tokenUsage + event.tokens > state.config!.totalTokenBudget) {
    throw new FactoryJournalError(`token usage for "${event.taskId}" would exceed the run budget`);
  }
  state.tokenUsage += event.tokens;
}

function applyTokenOverrunRecorded(state: FabricState, event: Extract<FactoryEvent, { kind: "token_overrun_recorded" }>): void {
  requireRun(state);
  const task = requireTask(state, event.taskId);
  assertKnownAttempt(task, event.attemptId);
  if (!Number.isInteger(event.tokens) || event.tokens < 0) {
    throw new FactoryJournalError("token overrun usage must be a non-negative integer");
  }
  if (!Number.isInteger(event.overrun) || event.overrun <= 0) {
    throw new FactoryJournalError("token overrun must be a positive integer");
  }
  state.tokenUsage += event.tokens;
  state.tokenOverrun += event.overrun;
}

export function applyEvent(state: FabricState, event: FactoryEvent): FabricState {
  const next = structuredClone(state);
  switch (event.kind) {
    case "run_created":
      applyRunCreated(next, event);
      break;
    case "tasks_added":
      applyTasksAdded(next, event);
      break;
    case "tasks_revised":
      applyTasksRevised(next, event);
      break;
    case "replan_proposed":
      applyReplanProposed(next, event);
      break;
    case "replan_accepted":
      applyReplanAccepted(next);
      break;
    case "replan_discarded":
      applyReplanDiscarded(next);
      break;
    case "attempt_started":
      applyAttemptStarted(next, event);
      break;
    case "candidate_sealed":
      applyCandidateSealed(next, event);
      break;
    case "evidence_recorded":
      applyEvidenceRecorded(next, event);
      break;
    case "owner_acceptance_recorded":
      applyOwnerAcceptanceRecorded(next, event);
      break;
    case "judge_reviewed":
      applyJudgeReviewed(next, event);
      break;
    case "integration_intent_recorded":
      applyIntegrationIntentRecorded(next, event);
      break;
    case "integration_completed":
      applyIntegrationCompleted(next, event);
      break;
    case "task_failed":
      applyTaskFailed(next, event);
      break;
    case "token_usage_recorded":
      applyTokenUsageRecorded(next, event);
      break;
    case "token_overrun_recorded":
      applyTokenOverrunRecorded(next, event);
      break;
    default: {
      const exhaustive: never = event;
      throw new FactoryJournalError(`unknown event kind ${JSON.stringify(exhaustive)}`);
    }
  }
  return next;
}

export function replayJournal(events: readonly FactoryEvent[]): FabricState {
  let state = emptyFabricState();
  for (const event of events) {
    state = applyEvent(state, event);
  }
  return state;
}

export class FactoryJournal {
  private readonly history: FactoryEvent[] = [];
  private projection: FabricState;

  constructor(events: readonly FactoryEvent[] = []) {
    this.projection = emptyFabricState();
    for (const event of events) {
      this.projection = applyEvent(this.projection, event);
      this.history.push(event);
    }
  }

  append(event: FactoryEvent): void {
    this.projection = applyEvent(this.projection, event);
    this.history.push(event);
  }

  get sequence(): number {
    return this.history.length;
  }

  get state(): FabricState {
    return structuredClone(this.projection);
  }

  replay(): FabricState {
    return replayJournal(this.history);
  }
}