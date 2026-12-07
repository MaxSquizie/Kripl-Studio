export const ROLE_NAMES = ["director", "worker", "judge"] as const;

export type RoleName = (typeof ROLE_NAMES)[number];

export interface RoleSettings {
  role: RoleName;
  modelId: string;
  maxTokensPerTurn: number;
  maxAttempts: number;
  timeoutMs: number;
}

export interface CheckDefinition {
  id: string;
  description: string;
  kind: "command" | "manual";
  argv?: string[];
  timeoutMs?: number;
}

export const DEFAULT_WORKER_ID = "default-worker";

export const DEFAULT_WORKER_NAME = "Default Worker";

export interface WorkerProfile {
  id: string;
  name: string;
  role: RoleName;
  modelId: string;
  instructions: string | null;
}

export interface TaskNode {
  id: string;
  title: string;
  instruction: string;
  writeScope: string[];
  dependsOn: string[];
  checkIds: string[];
  maxAttempts: number;
}

export type TaskStatus = "queued" | "in_progress" | "integrating" | "integrated" | "failed";

export interface TaskState {
  node: TaskNode;
  status: TaskStatus;
  attemptCount: number;
  currentAttemptId: string | null;
  lastAttemptId: string | null;
}

export interface FabricRunConfig {
  id: string;
  name: string;
  objective: string;
  totalTokenBudget: number;
  maxSteps: number;
}

export interface CandidateRevision {
  taskId: string;
  attemptId: string;
  revision: string;
  files: string[];
  workerId: string;
  workerName: string;
}

export interface IntegrationIntent {
  taskId: string;
  attemptId: string;
  candidateRevision: string;
  previousRevision: string;
}

export type EvidenceOutcome = "passed" | "failed" | "unavailable";

export type JudgeVerdict = "accept" | "reject";

export interface JudgeReview {
  taskId: string;
  attemptId: string;
  revision: string;
  verdict: JudgeVerdict;
  findings: string[];
}

export interface OwnerAcceptance {
  taskId: string;
  attemptId: string;
  revision: string;
}

export interface EvidenceRecord {
  taskId: string;
  attemptId: string;
  checkId: string;
  revision: string;
  outcome: EvidenceOutcome;
}