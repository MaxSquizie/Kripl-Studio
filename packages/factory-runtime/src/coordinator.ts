import type { FabricState } from "./journal.ts";
import type { JudgeVerdict, TaskState } from "./types.ts";
import { DomainValidationError, validateJudgeReviewFields } from "./graph.ts";

export interface JudgeReviewInput {
  verdict: JudgeVerdict;
  findings: string[];
}

export type AcceptancePhase =
  | "worker_done"
  | "gate_run"
  | "judge_reviewed"
  | "acceptance_hold"
  | "integration_ready";

export interface IntegrationStep {
  taskId: string;
  attemptId: string;
  candidateRevision: string;
}

const REVIEW_INPUT_KEYS = new Set(["role", "verdict", "findings"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireTask(state: FabricState, taskId: string): TaskState {
  const task = state.tasks[taskId];
  if (!task) {
    throw new DomainValidationError(`unknown task "${taskId}"`);
  }
  return task;
}

export function parseJudgeReview(input: unknown): JudgeReviewInput {
  if (!isPlainObject(input)) {
    throw new DomainValidationError("judge review must be a JSON object");
  }
  for (const key of Object.keys(input)) {
    if (!REVIEW_INPUT_KEYS.has(key)) {
      throw new DomainValidationError(`judge review must not contain the field "${key}"`);
    }
  }
  if (input["role"] !== "judge") {
    throw new DomainValidationError("judge review role must be pinned to \"judge\"");
  }
  const verdict = input["verdict"];
  validateJudgeReviewFields(verdict, input["findings"]);
  return { verdict, findings: [...(input["findings"] as string[])] };
}

function evidenceOn(state: FabricState, attemptId: string, revision: string, checkId: string) {
  return state.evidence.find(
    (record) => record.attemptId === attemptId && record.revision === revision && record.checkId === checkId
  );
}

export function deriveAcceptancePhase(state: FabricState, taskId: string): AcceptancePhase {
  const task = requireTask(state, taskId);
  const attemptId = task.currentAttemptId;
  if (attemptId === null) {
    return "worker_done";
  }
  const candidate = state.candidates[attemptId];
  if (!candidate) {
    return "worker_done";
  }
  const review = state.reviews[attemptId];
  const kindOf = (checkId: string) => state.checks.find((check) => check.id === checkId)?.kind;
  const commandCheckIds = task.node.checkIds.filter((checkId) => kindOf(checkId) === "command");
  const manualCriteria = task.node.checkIds.some((checkId) => kindOf(checkId) === "manual");

  const commandsEvidenced = commandCheckIds.every(
    (checkId) => evidenceOn(state, attemptId, candidate.revision, checkId) !== undefined
  );
  const blockingEvidence = state.evidence.some(
    (record) => record.attemptId === attemptId && record.revision === candidate.revision && record.outcome !== "passed"
  );
  const commandsPassed = commandCheckIds.every(
    (checkId) => evidenceOn(state, attemptId, candidate.revision, checkId)?.outcome === "passed"
  );
  const acceptance = state.acceptances[attemptId];
  const acceptanceBound = acceptance !== undefined && acceptance.revision === candidate.revision;

  if (!commandsEvidenced || blockingEvidence) {
    return "gate_run";
  }
  if (review === undefined) {
    return "gate_run";
  }
  if (review.verdict === "reject") {
    return "judge_reviewed";
  }
  if (manualCriteria && !acceptanceBound) {
    return "acceptance_hold";
  }
  if (commandsPassed && (!manualCriteria || acceptanceBound)) {
    return "integration_ready";
  }
  return "judge_reviewed";
}

export function nextIntegrationStep(state: FabricState, taskId: string): IntegrationStep | null {
  const task = requireTask(state, taskId);
  if (task.status !== "in_progress") {
    return null;
  }
  if (state.intents[taskId] !== undefined) {
    return null;
  }
  const attemptId = task.currentAttemptId;
  if (attemptId === null) {
    return null;
  }
  const candidate = state.candidates[attemptId];
  if (!candidate) {
    return null;
  }
  if (deriveAcceptancePhase(state, taskId) !== "integration_ready") {
    return null;
  }
  return {
    taskId: task.node.id,
    attemptId,
    candidateRevision: candidate.revision
  };
}