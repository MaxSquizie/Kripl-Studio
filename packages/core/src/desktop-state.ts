import type { PermissionPolicy } from "./permissions.js";
import type { RuntimePolicy } from "./network-policy.js";
import type { WorkspaceDescriptor } from "./workspace-runtime.js";

export interface RecentProject {
  path: string;
  name: string;
  lastOpenedAt: number;
}

export interface PersistedWorkspaceView {
  type: "agent" | "file" | "diff";
  path?: string;
}

export interface DesktopUiState {
  workspaceView: PersistedWorkspaceView;
  expandedDirectories: string[];
}

/**
 * Optional per-model generation tuning.
 *
 * - `systemPrompt` is appended to the agent's system prompt on every turn.
 * - `temperature` overrides sampling temperature (0-2); absent = provider default.
 */
export interface ModelTuning {
  systemPrompt?: string;
  temperature?: number;
}

/**
 * User-tunable knobs for the model-independent loop guard.
 *
 * Every field is optional; absent fields fall back to the guard defaults.
 * These are applied live to running agents without restarting them.
 */
export interface LoopGuardSettings {
  /** Master switch. When false the guard never intervenes. */
  enabled?: boolean;
  /** Consecutive identical reasoning blocks considered a loop. */
  textualRepeats?: number;
  /** Maximum period length for consecutive-repetition detection. */
  textualPeriodMax?: number;
  /** N-gram size for repeated-n-gram detection. */
  textualNgramSize?: number;
  /** N-gram occurrences considered a loop. */
  textualNgramRepeats?: number;
  /** Jaccard similarity threshold (0-1) considered a semantic loop. */
  semanticThreshold?: number;
  /** Minimum tokens for a reasoning segment to be compared semantically. */
  semanticMinTokens?: number;
  /** Identical tool calls considered an agentic loop. */
  agenticRepeatThreshold?: number;
  /**
   * Opt-in hard-break mode: on loop detection abort the current run and send a
   * correction prompt to continue the task, instead of a recoverable steer.
   * At most one hard break per user turn. Default: false.
   */
  hardBreak?: boolean;
}

export interface DesktopRuntimeSettings extends RuntimePolicy {
  permissions: PermissionPolicy;
  modelTuning?: ModelTuning;
  loopGuard?: LoopGuardSettings;
}

export interface DesktopPersistenceState {
  version: 1;
  recentProjects: RecentProject[];
  lastWorkspacePath?: string;
  lastSessionByWorkspace: Record<string, string>;
  ui: DesktopUiState;
  runtime: DesktopRuntimeSettings;
}

export interface DesktopBootstrapState {
  workspace: WorkspaceDescriptor | null;
  recentProjects: RecentProject[];
  lastSessionPath?: string;
  ui: DesktopUiState;
  runtime: DesktopRuntimeSettings;
}
