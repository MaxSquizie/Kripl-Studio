export type FactoryPlanningMode = "autonomous" | "plan-first" | "strict-plan";

export type FactoryTaskStatus = "queued" | "in_progress" | "integrating" | "integrated" | "failed";

export type FactoryWorkerRole = "director" | "worker" | "judge";

export type FactoryAcceptancePhase =
  | "worker_done"
  | "gate_run"
  | "judge_reviewed"
  | "acceptance_hold"
  | "integration_ready";

export type FactoryContinuousStopReason =
  | "completed"
  | "paused"
  | "stopped"
  | "bound_reached"
  | "task_failed"
  | "unavailable_verification"
  | "acceptance_hold"
  | "blocked";

export interface FactoryCheckDefinition {
  id: string;
  description: string;
  kind: "command" | "manual";
  argv?: string[];
  timeoutMs?: number;
}

export interface FactoryTokenReservationRecord {
  attemptId: string;
  taskId: string;
  reservedTokens: number;
  usedTokens: number | null;
  status: "reserved" | "settled" | "uncertain";
}

export interface FactoryRoleSnapshot {
  role: string;
  modelId: string;
  maxTokensPerTurn: number;
  maxAttempts: number;
  timeoutMs: number;
}

export interface FactoryWorkerSnapshot {
  id: string;
  name: string;
  role: FactoryWorkerRole;
  modelId: string;
  instructions: string | null;
}

export interface FactoryTaskSnapshot {
  id: string;
  title: string;
  instruction: string;
  writeScope: string[];
  dependsOn: string[];
  checkIds: string[];
  maxAttempts: number;
  status: FactoryTaskStatus;
  attemptCount: number;
  currentAttemptId: string | null;
  lastAttemptId: string | null;
  assignedWorkerId: string | null;
}

export interface FactoryRunSnapshot {
  id: string;
  name: string;
  objective: string;
  totalTokenBudget: number;
  maxSteps: number;
  draft: boolean;
  interrupted: boolean;
  sequence: number;
  planned: boolean;
  roles: FactoryRoleSnapshot[];
  workers: FactoryWorkerSnapshot[];
  tasks: FactoryTaskSnapshot[];
  tokenUsage: number;
  tokenOverrun: number;
  pendingPlanRevision: boolean;
}

export interface FactoryTurnActivity {
  role: string;
  modelId: string;
  phase: "running" | "completed" | "failed";
  startedAt: number;
  finishedAt: number | null;
  contextWindow?: number | null;
  contextTokens?: number | null;
  usedTokens?: number | null;
}

export interface FactoryExecutionActivity {
  runId: string;
  executionId: string | null;
  control: "running" | "paused" | "stopped" | null;
  activeAttempts: number | null;
  quarantined: boolean;
  activeTurns: FactoryTurnActivity[];
  lastTurn: FactoryTurnActivity | null;
  tokenUsage: number;
  tokenOverrun: number;
  reservations: FactoryTokenReservationRecord[];
}

export interface FactoryCandidateSnapshot {
  taskId: string;
  attemptId: string;
  revision: string;
  files: string[];
  workerId: string;
  workerName: string;
}

export interface FactoryCandidateDiff {
  runId: string;
  taskId: string;
  attemptId: string;
  revision: string;
  path: string;
  diff: string;
}

export interface FactoryAcceptanceHoldSnapshot {
  taskId: string;
  attemptId: string;
  revision: string;
  manualCheckIds: string[];
}

export interface FactoryOwnerDecisionSnapshot {
  runId: string;
  sequence: number;
  interrupted: boolean;
  pendingPlanRevision: { taskIds: string[] } | null;
  acceptanceHoldTasks: FactoryAcceptanceHoldSnapshot[];
  uncertainReservations: FactoryTokenReservationRecord[];
}

export interface FactoryExecutionRef {
  runId: string;
  executionId: string;
}

export interface FactoryExecutionSnapshot {
  runId: string;
  executionId: string;
  state: "running" | "paused" | "stopped";
  activeAttempts: number;
  pendingControl: "pause" | "stop" | "cancel" | null;
  lockRetained: boolean;
  quarantined: boolean;
  terminationFailure: string | null;
}

export interface FactoryPlanningInitiation {
  runId: string;
  executionId: string;
  mode: FactoryPlanningMode;
  sequence: number;
}

export interface FactoryOwnerPlanSubmission {
  runId: string;
  executionId: string;
  taskIds: string[];
  sequence: number;
}

export interface FactoryOwnerPlanRevisionProposal {
  runId: string;
  executionId: string;
  taskIds: string[];
  sequence: number;
}

export interface FactoryPlanRevisionAcceptance {
  runId: string;
  executionId: string;
  acceptedTaskIds: string[];
  sequence: number;
}

export interface FactoryTaskStepResult {
  runId: string;
  executionId: string;
  taskId: string;
  attemptId: string;
  attemptNo: number;
  sequence: number;
  phase: FactoryAcceptancePhase;
  taskStatus: FactoryTaskStatus;
}

export interface FactoryContinuousRunResult {
  runId: string;
  executionId: string;
  stopReason: FactoryContinuousStopReason;
  detail: string | null;
  stoppedTaskId: string | null;
  stepsExecuted: number;
  steps: readonly FactoryTaskStepResult[];
  sequence: number;
}

export interface FactoryOwnerAcceptanceRecord {
  runId: string;
  executionId: string;
  taskId: string;
  attemptId: string;
  revision: string;
  sequence: number;
}

export type FactoryDocumentRole = "requirement" | "reference" | "artifact";

export type FactoryDocumentFormat = "text" | "pdf" | "docx" | "image";

export interface FactoryDocumentListing {
  id: string;
  name: string;
  role: FactoryDocumentRole;
  format: FactoryDocumentFormat;
  digest: string;
  byteLength: number;
}

export interface FactoryApprovedCheckRecord {
  check: FactoryCheckDefinition;
  approvedAt: number;
}

export interface FactoryCheckRegistrationResult {
  runId: string;
  check: FactoryCheckDefinition;
  approvedAt: number;
}

export interface FactoryTerminationConfirmation {
  confirmed: boolean;
  failure: string | null;
}

export interface FactoryWorktreeInspection {
  attemptId: string | null;
  taskId: string | null;
  worktreePath: string;
  registered: boolean;
  present: boolean;
}

export interface FactoryIntentReconciliation {
  taskId: string;
  attemptId: string;
  outcome: "integrated" | "held" | "unresolved";
  observedRevision: string | null;
  failure: string | null;
}

export interface FactoryInterruptedRunReport {
  runId: string;
  name: string;
  interrupted: boolean;
  uncertainReservations: FactoryTokenReservationRecord[];
}

export interface FactoryRecoveryScan {
  interruptedRuns: FactoryInterruptedRunReport[];
}

export interface FactoryRunRecoveryResult {
  runId: string;
  interrupted: boolean;
  termination: FactoryTerminationConfirmation;
  worktrees: FactoryWorktreeInspection[];
  intents: FactoryIntentReconciliation[];
  uncertainReservations: FactoryTokenReservationRecord[];
  complete: boolean;
  blockers: string[];
  interruptedFlagCleared: boolean;
}

export interface FactoryHandoffResult {
  runId: string;
  taskId: string;
  revision: string;
  copied: string[];
  skipped: string[];
}

export interface FactoryExecutionCommand {
  runId: string;
  executionId: string;
  expectedSequence: number;
}

export interface FactoryPlanCommand extends FactoryExecutionCommand {
  mode: FactoryPlanningMode;
}

export interface FactoryOwnerPlanCommand extends FactoryExecutionCommand {
  plan: unknown;
}

export interface FactoryStepCommand extends FactoryExecutionCommand {
  taskId?: string | null;
}

export interface FactoryRetryCommand extends FactoryExecutionCommand {
  taskId: string;
}

export interface FactoryRunCommand extends FactoryExecutionCommand {
  stepBound?: number;
}

export interface FactoryControlCommand extends FactoryExecutionCommand {
  request: "pause" | "resume" | "stop";
}

export interface FactoryAcceptanceCommand extends FactoryExecutionCommand {
  taskId: string;
}

export interface FactoryWorkerProfileInput {
  id: string;
  name: string;
  role: FactoryWorkerRole;
  modelId: string;
  instructions: string | null;
}

export interface FactoryWorkerUpsertCommand extends FactoryExecutionCommand {
  profile: FactoryWorkerProfileInput;
}

export interface FactoryWorkerUpsertResult {
  runId: string;
  worker: FactoryWorkerSnapshot;
  sequence: number;
}

export interface FactoryWorkerAssignCommand extends FactoryExecutionCommand {
  taskId: string;
  workerId?: string | null;
}

export interface FactoryWorkerAssignmentResult {
  runId: string;
  taskId: string;
  workerId: string | null;
  sequence: number;
}

export interface FactoryCheckCommand extends FactoryExecutionCommand {
  checkId: string;
  argv: string[];
  description: string;
  timeoutMs: number;
}

export interface FactoryHandoffCommand extends FactoryExecutionCommand {
  taskId: string;
  checkoutPath: string;
}

export interface FactoryCandidateDiffRequest {
  runId: string;
  attemptId: string;
  path: string;
}

export interface FactoryKriplSurface {
  factoryStartExecution(runId: string): Promise<FactoryExecutionRef>;
  factoryEndExecution(executionId: string): Promise<void>;
  factoryPlan(request: FactoryPlanCommand): Promise<FactoryPlanningInitiation>;
  factorySubmitOwnerPlan(request: FactoryOwnerPlanCommand): Promise<FactoryOwnerPlanSubmission>;
  factoryProposeOwnerPlanRevision(
    request: FactoryOwnerPlanCommand
  ): Promise<FactoryOwnerPlanRevisionProposal>;
  factoryAcceptPlanRevision(request: FactoryExecutionCommand): Promise<FactoryPlanRevisionAcceptance>;
  factoryStep(request: FactoryStepCommand): Promise<FactoryTaskStepResult>;
  factoryRetry(request: FactoryRetryCommand): Promise<FactoryTaskStepResult>;
  factoryRun(request: FactoryRunCommand): Promise<FactoryContinuousRunResult>;
  factoryControl(request: FactoryControlCommand): Promise<FactoryExecutionSnapshot>;
  factoryAcceptTask(request: FactoryAcceptanceCommand): Promise<FactoryOwnerAcceptanceRecord>;
  factoryUpsertWorker(request: FactoryWorkerUpsertCommand): Promise<FactoryWorkerUpsertResult>;
  factoryAssignWorker(request: FactoryWorkerAssignCommand): Promise<FactoryWorkerAssignmentResult>;
  factoryRegisterCheck(request: FactoryCheckCommand): Promise<FactoryCheckRegistrationResult>;
  factoryRecoveryStatus(): Promise<FactoryRecoveryScan>;
  factoryRecoverRun(runId: string): Promise<FactoryRunRecoveryResult>;
  factoryHandoff(request: FactoryHandoffCommand): Promise<FactoryHandoffResult>;
  factoryListRuns(): Promise<FactoryRunSnapshot[]>;
  factoryListApprovedChecks(runId: string): Promise<FactoryApprovedCheckRecord[]>;
  factoryListDocuments(runId: string): Promise<FactoryDocumentListing[]>;
  factoryListCandidates(runId: string): Promise<FactoryCandidateSnapshot[]>;
  factoryCandidateDiff(request: FactoryCandidateDiffRequest): Promise<FactoryCandidateDiff>;
  factoryExecutionActivity(runId: string): Promise<FactoryExecutionActivity>;
  factoryOwnerDecisions(runId: string): Promise<FactoryOwnerDecisionSnapshot>;
}