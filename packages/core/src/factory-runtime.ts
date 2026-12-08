import type { AgentInteractionRequest } from "./events.js";
import type { AgentRuntime } from "./agent-runtime.js";
import type { LocalModelSelection } from "./model-provider.js";

export type FactoryRole = "director" | "worker" | "judge" | "researcher" | "critic";
export type FactoryAutonomy = "autonomous" | "plan-first" | "strict-plan";
export type FactoryPhase = "draft" | "running" | "paused" | "stopped" | "completed";
export type FactoryTaskStatus = "queued" | "running" | "submitted" | "review" | "verified" | "held" | "rejected" | "failed" | "integrated" | "cancelled";

export interface FactoryDocument {
  id: string;
  name: string;
  digest: string;
  purpose: "requirement" | "reference" | "artifact";
}

export interface FactoryDefinition {
  id: string;
  name: string;
  repositoryPath: string;
  baseRevision: string;
  objective: string;
  autonomy: FactoryAutonomy;
  documents: FactoryDocument[];
}

export interface FactoryCriterion {
  id: string;
  description: string;
  proof: { kind: "check"; checkId: string } | { kind: "manual" };
}

export interface FactoryTaskDefinition {
  id: string;
  title: string;
  instruction: string;
  dependencies: string[];
  allowedPaths: string[];
  criteria: FactoryCriterion[];
  maxAttempts: number;
}

export interface FactoryApprovedCheck {
  id: string;
  executable: string;
  args: string[];
  timeoutMs: number;
  criticOnly?: boolean;
  acceptsCriticInput?: boolean;
  requiredAtCompletion?: boolean;
}

export interface FactoryConfiguredCheck extends FactoryApprovedCheck {
  description: string;
}

export type FactoryCheckInput = Omit<FactoryConfiguredCheck, "id">;

export interface FactoryGateEvidence {
  revision: string;
  results: { criterionId: string; status: "passed" | "failed" | "unavailable"; diagnostic?: string }[];
}

export interface FactoryJudgeEvidence {
  revision: string;
  judgeId: string;
  verdict: "accept" | "reject" | "hold";
  findings: string[];
  semanticProofs?: { criterionId: string; rationale: string }[];
}

export interface FactoryWorkerInput {
  name: string;
  assignment: "automatic" | "manual";
  modelId?: string;
  additionalInstructions?: string;
}

export interface FactoryWorkerProfile extends FactoryWorkerInput {
  id: string;
}

export interface FactoryTaskState {
  definition: FactoryTaskDefinition;
  status: FactoryTaskStatus;
  attempts: number;
  rechecks?: number;
  replanAttempts?: number;
  extraAttempts?: number;
  recoveryDiagnostic?: string;
  graphRecoveryFailures?: number;
  graphRecoveryResponse?: string;
  workerDiagnostic?: string;
  attemptId?: string;
  workerId?: string;
  assignedWorkerId?: string;
  candidateRevision?: string;
  integrationRevision?: string;
  gate?: FactoryGateEvidence;
  judge?: FactoryJudgeEvidence;
  reason?: string;
  retryFeedback?: string;
  manualApproval?: { revision: string; criterionIds: string[] };
  semanticReview?: boolean;
  reviewDiagnostic?: { revision: string; response: string; error: string };
}

export function factoryTaskAttemptLimit(task: FactoryTaskState): number {
  return task.definition.maxAttempts + (task.extraAttempts ?? 0);
}

export interface FactoryTaskReplacement {
  taskId: string;
  completionTaskId: string;
  reason: string;
}

export interface FactoryRetiredTask {
  task: FactoryTaskState;
  replacementIds: string[];
  completionTaskId: string;
  reason: string;
}

export interface FactoryPlanRevision {
  request: string;
  tasks: FactoryTaskDefinition[];
  replacement?: FactoryTaskReplacement;
}

export interface FactoryPlanDiscovery {
  revision: string;
  summary: string;
  timestamp: number;
  tokens: number | null;
}

export interface FactoryPlanDiagnostic {
  id: string;
  kind: "plan" | "revision";
  attempt: number;
  revision: string;
  timestamp: number;
  response: string;
  error: string;
  tokens: number | null;
}

export type FactoryCriticStage = "plan" | "product";

export interface FactoryCriticFinding {
  severity: "blocking" | "risk";
  evidenceKind: "inspection" | "hypothesis";
  title: string;
  evidence: string;
  reproduction: string;
  impact: string;
}

export interface FactoryCriticProbeRequest {
  checkId: string;
  scenario: string;
  expectedExitCode: number;
  input?: string;
}

export interface FactoryCriticProbeEvidence extends FactoryCriticProbeRequest {
  retest?: true;
  required?: true;
  status: "passed" | "failed" | "unavailable";
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  reason?: string;
  durationMs: number;
}

export interface FactoryCriticAudit {
  stage: FactoryCriticStage;
  revision: string;
  planKey: string;
  findings: FactoryCriticFinding[];
  limitations: string[];
  probes: FactoryCriticProbeEvidence[];
}

export function factoryCriticBlocks(audit: FactoryCriticAudit): boolean {
  return audit.findings.some(finding => finding.severity === "blocking") || audit.probes.some(probe => probe.status === "failed" || ((probe.retest || probe.required) && probe.status === "unavailable"));
}

export interface FactorySnapshot {
  definition: FactoryDefinition;
  phase: FactoryPhase;
  stoppedFrom?: "draft" | "running" | "paused";
  sequence: number;
  tasks: FactoryTaskState[];
  retiredTasks?: FactoryRetiredTask[];
  workers?: FactoryWorkerProfile[];
  autoConfirmRequests?: boolean;
  autonomousAcceptance?: boolean;
  checks?: FactoryConfiguredCheck[];
  pendingPlanRevision?: FactoryPlanRevision;
  lastPlanDiagnostic?: FactoryPlanDiagnostic;
  planDiscovery?: FactoryPlanDiscovery;
  criticEnabled?: true;
  criticAttempts?: Record<FactoryCriticStage, number>;
  criticAttemptWindows?: Partial<Record<FactoryCriticStage, { key: string; count: number }>>;
  criticRepairWindow?: { key: string; count: number };
  criticFinalWindow?: { key: string; count: number };
  criticRepairs?: number;
  criticFinalAttempts?: number;
  criticPlan?: FactoryCriticAudit;
  criticPlanRelease?: { revision: string; planKey: string; reason: string };
  criticProduct?: FactoryCriticAudit;
  criticProductStale?: true;
  criticRequiredProbes?: FactoryCriticProbeRequest[];
  criticPendingProbes?: { revision: string; planKey: string; probes: FactoryCriticProbeEvidence[] };
  criticFinalJudge?: FactoryJudgeEvidence & { planKey: string };
  criticDiagnostic?: string;
}

type Attempt = { taskId: string; attemptId: string };
export type FactoryEvent =
  | { type: "run.started" }
  | { type: "run.paused" }
  | { type: "run.resumed" }
  | { type: "run.stopped" }
  | { type: "run.completed" }
  | { type: "run.recovered"; preserveCandidates?: true }
  | { type: "run.critic-enabled" }
  | { type: "budget.changed"; previous: FactoryBudgetSettings; next: FactoryBudgetSettings }
  | { type: "critic.started"; stage: FactoryCriticStage }
  | { type: "critic.audited"; audit: FactoryCriticAudit }
  | { type: "critic.plan-released"; revision: string; planKey: string; reason: string }
  | { type: "critic.probe-recorded"; revision: string; planKey: string; probe: FactoryCriticProbeEvidence }
  | { type: "critic.repair-started" }
  | { type: "critic.final-started" }
  | { type: "critic.final-judged"; evidence: FactoryJudgeEvidence & { planKey: string } }
  | { type: "critic.diagnostic"; reason: string }
  | { type: "tasks.added"; tasks: FactoryTaskDefinition[] }
  | { type: "plan.reset" }
  | { type: "plan.discovered"; discovery: FactoryPlanDiscovery }
  | { type: "plan.invalid"; diagnostic: FactoryPlanDiagnostic }
  | { type: "plan.revision-proposed"; proposal: FactoryPlanRevision }
  | { type: "plan.revision-accepted" }
  | { type: "plan.revision-discarded" }
  | { type: "worker.saved"; worker: FactoryWorkerProfile }
  | { type: "run.auto-confirm"; enabled: boolean }
  | { type: "run.autonomous-acceptance"; enabled: boolean }
  | ({ type: "task.review-invalid"; revision: string; response: string; error: string } & Attempt)
  | ({ type: "task.recheck" } & Attempt)
  | { type: "check.approved"; check: FactoryConfiguredCheck }
  | { type: "check.removed"; checkId: string }
  | { type: "task.assigned"; taskId: string; workerId: string | null }
  | ({ type: "task.started"; workerId: string } & Attempt)
  | ({ type: "task.submitted"; revision: string; workerDiagnostic?: string } & Attempt)
  | ({ type: "task.manual-approved"; revision: string; criterionIds: string[] } & Attempt)
  | ({ type: "task.gated"; evidence: FactoryGateEvidence } & Attempt)
  | ({ type: "task.judged"; evidence: FactoryJudgeEvidence } & Attempt)
  | ({ type: "task.failed"; reason: string } & Attempt)
  | ({ type: "task.held"; reason: string } & Attempt)
  | { type: "task.retried"; taskId: string }
  | { type: "task.replan-attempted"; taskId: string }
  | { type: "task.replan-failed"; taskId: string; reason: string }
  | { type: "task.graph-recovery-failed"; taskId: string; reason: string; response?: string }
  | { type: "task.replanned"; taskId: string; instruction: string }
  | { type: "task.cancelled"; taskId: string }
  | ({ type: "task.integrated"; revision: string; gate: FactoryGateEvidence; judge: FactoryJudgeEvidence } & Attempt);

export interface FactoryEventRecord {
  schemaVersion: 1;
  runId: string;
  sequence: number;
  timestamp: number;
  event: FactoryEvent;
}

export type FactoryModelCapability = "tools" | "images" | "structured-output";
export interface FactoryModelProfile {
  id: string;
  connection: LocalModelSelection;
  resourceGroup: string;
  maxConcurrent: number;
  roles: FactoryRole[];
  capabilities: FactoryModelCapability[];
}

export interface FactoryResourceGroup {
  id: string;
  maxConcurrent: number;
}

export interface FactoryModelRequest {
  role: FactoryRole;
  requiredCapabilities: FactoryModelCapability[];
  preferredModelId?: string;
}

export interface FactoryModelLease {
  id: string;
  model: FactoryModelProfile;
}

export const FACTORY_MAX_TOKEN_LIMIT = 1_000_000_000_000;

export function factoryAllowsUnlimitedBudget(models: readonly FactoryModelProfile[]): boolean {
  return models.length > 0 && models.every(({ connection }) => {
    try {
      const url = new URL(connection.endpoint);
      return (connection.server === undefined || connection.server === "lm-studio" || connection.server === "unsloth") &&
        (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase().replace(/\.$/, ""));
    } catch { return false; }
  });
}

export interface FactoryBudgetLimits {
  totalTokens: number | null;
  perTaskTokens?: number;
}

export interface FactoryBudgetSettings {
  limits: FactoryBudgetLimits;
  criticTokenBudget: number | null;
}

export interface FactoryTokenReservation {
  id: string;
  tokens: number;
  role?: FactoryRole;
  modelId?: string;
  attempt?: { taskId: string; attemptId: string };
}

export interface FactoryBudgetSnapshot {
  limit: number | null;
  spent: number;
  estimated?: number;
  criticSpent?: number;
  criticReserved?: number;
  reserved: number;
  uncertain: number;
  remaining: number | null;
}

export interface FactoryStoredRun {
  snapshot: FactorySnapshot;
  limits: FactoryBudgetLimits;
  budget: FactoryBudgetSnapshot;
}

export interface FactoryReservationRecord extends FactoryTokenReservation {
  state: "open" | "uncertain" | "settled";
  actualTokens?: number;
  estimatedTokens?: number;
}

export interface FactoryIntegrationIntent {
  previousRevision: string;
  event: Extract<FactoryEvent, { type: "task.integrated" }>;
}

export interface FactoryAgentLaunch {
  agentId: string;
  role: FactoryRole;
  model: FactoryModelProfile;
  systemInstruction: string;
  access: "read-only" | "worker" | "no-tools";
  allowedPaths?: string[];
}

export interface FactoryAgentHost {
  create(launch: FactoryAgentLaunch): Promise<AgentRuntime>;
}

export interface FactoryRoleSettings {
  modelId?: string;
  reservationTokens: number;
  timeoutMs: number;
  additionalInstructions?: string;
}

export interface FactoryCoordinatorSettings {
  approvedCheckIds: string[];
  roles: Record<"director" | "worker" | "judge", FactoryRoleSettings> & { critic?: FactoryRoleSettings };
  maxPlanRepairs: number;
  maxParallelWorkers?: number;
  stagedPlanning?: boolean;
  criticTokenBudget?: number;
}

export interface FactoryRunConfiguration {
  workspaceRoot: string;
  models: FactoryModelProfile[];
  resourceGroups: FactoryResourceGroup[];
  coordinator: FactoryCoordinatorSettings;
}

export interface FactoryDocumentText {
  document: FactoryDocument;
  text: string;
}

export interface FactoryCreateRequest {
  name: string;
  repositoryPath: string;
  baseRevision: string;
  objective: string;
  autonomy: FactoryAutonomy;
  documents: FactoryDocument[];
  limits: FactoryBudgetLimits;
  models: FactoryModelProfile[];
  resourceGroups: FactoryResourceGroup[];
  coordinator: FactoryCoordinatorSettings;
}

export interface FactoryRunSummary {
  id: string;
  name: string;
  repositoryPath: string;
  phase: FactoryPhase;
  sequence: number;
  recoveryRequired: boolean;
}

export interface FactoryAgentActivity {
  agentId: string;
  role: FactoryRole;
  modelId: string;
  phase: "starting" | "running" | "disposing";
  startedAt: number;
  lastProgressAt?: number;
  stage?: "waiting" | "thinking" | "generating" | "tool" | "confirmation";
  currentTool?: string;
  generatedChars?: number;
  reportedTokens?: number;
  responseTail?: string;
}

export interface FactoryExecutionState {
  id: string;
  kind: "plan" | "step" | "run" | "replan";
  startedAt: number;
  control?: "pause" | "stop";
  activity?: FactoryAgentActivity;
  activities?: FactoryAgentActivity[];
  interaction?: AgentInteractionRequest;
}

export interface FactoryRunView {
  run: FactoryStoredRun;
  configuration: Omit<FactoryRunConfiguration, "workspaceRoot"> | null;
  workers: FactoryWorkerProfile[];
  execution?: FactoryExecutionState;
  recoveryRequired: boolean;
}

export interface FactoryDesktopApi {
  listFactoryRuns(): Promise<FactoryRunSummary[]>;
  getFactoryRun(id: string): Promise<FactoryRunView>;
  getFactoryBaseRevision(repositoryPath: string): Promise<string>;
  createFactoryRun(request: FactoryCreateRequest): Promise<FactoryRunView>;
  pickFactoryDocuments(purpose: FactoryDocument["purpose"]): Promise<FactoryDocument[]>;
  readFactoryDocument(runId: string, documentId: string): Promise<FactoryDocumentText>;
  commandFactoryRun(runId: string, command: FactoryDesktopCommand): Promise<FactoryDesktopCommandResult>;
  listFactoryChanges(runId: string): Promise<FactoryChangedFile[]>;
  getFactoryFileDiff(runId: string, attemptId: string, path: string): Promise<string>;
  pickFactoryCheckExecutable(): Promise<string | null>;
  respondFactoryInteraction(runId: string, executionId: string, requestId: string, confirmed: boolean): Promise<FactoryRunView>;
  requestFactoryControl(runId: string, executionId: string, control: "pause" | "stop"): Promise<FactoryRunView>;
}

export type FactoryDesktopCommand =
  | { kind: "plan" | "approve" | "step" | "run" | "pause" | "resume" | "stop" | "apply-revision" | "discard-revision" | "reset-planning" | "delete" | "enable-critic" | "export-result" | "recover" | "report"; expectedSequence: number }
  | { kind: "owner-plan" | "replan" | "owner-revision"; expectedSequence: number; text: string }
  | { kind: "retry"; expectedSequence: number; taskId: string }
  | { kind: "update-budget"; expectedSequence: number; budget: FactoryBudgetSettings }
  | { kind: "approve-candidate"; expectedSequence: number; taskId: string; attemptId: string; revision: string }
  | { kind: "approve-check"; expectedSequence: number; check: FactoryCheckInput }
  | { kind: "remove-check"; expectedSequence: number; checkId: string }
  | { kind: "auto-confirm" | "autonomous-acceptance"; expectedSequence: number; enabled: boolean }
  | { kind: "save-worker"; expectedSequence: number; workerId?: string; worker: FactoryWorkerInput }
  | { kind: "assign-worker"; expectedSequence: number; taskId: string; workerId: string | null };

export interface FactoryDesktopCommandResult {
  view: FactoryRunView;
  deleted?: true;
  report?: string;
  reason?: string;
}

export interface FactoryCandidateRecord {
  taskId: string;
  attemptId: string;
  workerId: string;
  revision: string;
  allowedPaths: string[];
}

export interface FactoryChangedFile {
  taskId: string;
  attemptId: string;
  workerId: string;
  revision: string;
  path: string;
  status: "added" | "modified" | "deleted";
}
