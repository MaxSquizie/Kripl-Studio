export type AfactoryTarget = { distribution: string; repository: string; taskId: string };
export type AfactoryAction = "doctor" | "plan" | "inspect" | "run" | "status" | "cancel" | "retry-gate" | "continue" | "report" | "deliver";
export type AfactoryRequest = AfactoryTarget & {
  action: AfactoryAction;
  goal?: string;
  acceptance?: string[];
  structuredAcceptance?: boolean;
  planId?: string;
  previousTaskId?: string;
  branch?: string;
  worktree?: string;
};
export type AfactoryResult = { exitCode: number; document: Record<string, unknown> | null; diagnostic: string; output?: string };
