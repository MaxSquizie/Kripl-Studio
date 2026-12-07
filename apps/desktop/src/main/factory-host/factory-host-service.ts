import { isAbsolute, join, resolve } from "node:path";
import type { NetworkMode, PermissionPolicy } from "@kripl/core";
import { normalizeLocalOpenAIBaseUrl } from "@kripl/local-openai-provider";
import { resolvePermissionEffect } from "@kripl/permissions";
import {
  deriveAcceptancePhase,
  FactoryCoordinator,
  FactoryDocumentStore,
  FactorySqliteStore,
  GateRunner,
  GitWorkspaceHost,
  isNormalizedRelativePath,
  StaleSequenceError,
  validateCheckDefinition
} from "@kripl/factory-runtime";
import type { CheckDefinition, TokenReservationRecord } from "@kripl/factory-runtime";
import type { FactoryEvent } from "@kripl/factory-runtime";
import type {
  AgentTurnHost,
  AgentTurnRequest,
  AgentTurnResult,
  ContinuousRunResult,
  DocumentFormat,
  DocumentRole,
  ExecutionControlRequest,
  OwnerAcceptanceRecord,
  OwnerPlanRevisionProposal,
  OwnerPlanSubmission,
  PlanRevisionAcceptance,
  PlanningInitiation,
  PlanningMode,
  RoleName,
  RoleSettings,
  TaskStepResult
} from "@kripl/factory-runtime";
import { PiFactoryAgentHost } from "@kripl/pi-adapter";
import type { FactoryAgentRole, FactoryAgentTurnUsage } from "@kripl/pi-adapter";
import { runAdmitted } from "../admission.js";
import { appendApprovedCheck, readApprovedChecks } from "./check-approvals.js";
import type { ApprovedCheckRecord } from "./check-approvals.js";
import {
  assertGitWorktree,
  copyFilesIntoCheckout,
  dirtyCheckoutFiles
} from "./checkout-handoff.js";
import { FactoryExecutionController } from "./execution-control.js";
import type {
  FactoryExecutionControlRef,
  FactoryExecutionSnapshot,
  FactoryExecutionTerminationPort
} from "./execution-control.js";
import { electronNativeDialogs } from "./native-dialogs.js";
import type { FactoryNativeDialogs } from "./native-dialogs.js";
import { FactoryStartupRecovery } from "./startup-recovery.js";
import type { FactoryRecoveryScan, FactoryRunRecoveryResult } from "./startup-recovery.js";

const MAX_CHECK_ID_LENGTH = 256;
const MAX_CHECK_DESCRIPTION_LENGTH = 65_536;
const MAX_CHECK_ARG_LENGTH = 32_768;
const MAX_CHECK_ARG_COUNT = 256;

export class FactoryHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryHostError";
  }
}

export interface FactoryHostServiceOptions {
  databasePath: string;
  agentDir: string;
  endpoint?: string;
  modelId?: string;
  networkMode?: NetworkMode;
  permissionPolicy?: PermissionPolicy;
  roleInstructions?: Partial<Record<FactoryAgentRole, string>>;
  defaultTurnTimeoutMs?: number;
  terminationTimeoutMs?: number;
  nativeDialogs?: FactoryNativeDialogs;
  contextWindow?: number;
}

export interface FactoryExecutionRef {
  runId: string;
  executionId: string;
}

export interface FactoryOperationRef {
  runId: string;
  executionId: string;
  expectedSequence: number;
}

export interface FactoryPlanRequest extends FactoryOperationRef {
  mode: PlanningMode;
}

export interface FactoryOwnerPlanRequest extends FactoryOperationRef {
  plan: unknown;
}

export interface FactoryRunDocumentListing {
  id: string;
  name: string;
  role: DocumentRole;
  format: DocumentFormat;
  digest: string;
  byteLength: number;
}

export interface FactoryStepRequest extends FactoryOperationRef {
  taskId?: string | null;
}

export interface FactoryRetryRequest extends FactoryOperationRef {
  taskId: string;
}

export interface FactoryRunRequest extends FactoryOperationRef {
  stepBound?: number;
}

export interface FactoryControlRequest extends FactoryOperationRef {
  request: ExecutionControlRequest | "cancel";
}

export interface FactoryAcceptanceRequest extends FactoryOperationRef {
  taskId: string;
}

export interface FactoryCheckRegistrationRequest extends FactoryOperationRef {
  checkId: string;
  argv: string[];
  description: string;
  timeoutMs: number;
}

export interface FactoryCheckRegistrationResult {
  runId: string;
  check: CheckDefinition;
  approvedAt: number;
}

export interface FactoryHandoffRequest extends FactoryOperationRef {
  taskId: string;
  checkoutPath: string;
}

export interface FactoryWorkerProfileInput {
  id: string;
  name: string;
  role: RoleName;
  modelId: string;
  instructions: string | null;
}

export interface FactoryWorkerUpsertRequest extends FactoryOperationRef {
  profile: FactoryWorkerProfileInput;
}

export interface FactoryWorkerSnapshot {
  id: string;
  name: string;
  role: RoleName;
  modelId: string;
  instructions: string | null;
}

export interface FactoryWorkerUpsertResult {
  runId: string;
  worker: FactoryWorkerSnapshot;
  sequence: number;
}

export interface FactoryWorkerAssignRequest extends FactoryOperationRef {
  taskId: string;
  workerId?: string | null;
}

export interface FactoryWorkerAssignmentResult {
  runId: string;
  taskId: string;
  workerId: string | null;
  sequence: number;
}

export interface FactoryHandoffResult {
  runId: string;
  taskId: string;
  revision: string;
  copied: string[];
  skipped: string[];
}

export interface FactoryRoleSnapshot {
  role: string;
  modelId: string;
  maxTokensPerTurn: number;
  maxAttempts: number;
  timeoutMs: number;
}

export interface FactoryTaskSnapshot {
  id: string;
  title: string;
  instruction: string;
  writeScope: string[];
  dependsOn: string[];
  checkIds: string[];
  maxAttempts: number;
  status: string;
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
  reservations: TokenReservationRecord[];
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
  uncertainReservations: TokenReservationRecord[];
}

export interface FactoryStartupRecoveryOutcome {
  recoveredRuns: string[];
  blockedRuns: Array<{ runId: string; blockers: string[] }>;
  error: string | null;
}

export type FactoryStartupRecoveryObserver = (outcome: FactoryStartupRecoveryOutcome) => void;

let factoryStartupRecoveryObserver: FactoryStartupRecoveryObserver | undefined;

export function registerFactoryStartupRecovery(observer?: FactoryStartupRecoveryObserver): void {
  factoryStartupRecoveryObserver = observer;
}

interface LiveFactoryTurn {
  runId: string;
  executionId: string;
  abort: AbortController;
  settled: Promise<void>;
}

interface FactoryTurnTarget {
  controller: FactoryExecutionController;
  ref: FactoryExecutionControlRef;
}

class FactoryTurnFencing implements FactoryExecutionTerminationPort {
  private readonly live = new Set<LiveFactoryTurn>();
  private readonly resolveTarget: () => FactoryTurnTarget | null;

  constructor(resolveTarget: () => FactoryTurnTarget | null) {
    this.resolveTarget = resolveTarget;
  }

  async runTurn<T>(
    runId: string,
    outerSignal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const target = this.resolveTarget();
    const abort = new AbortController();
    let markSettled: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const turn: LiveFactoryTurn = {
      runId,
      executionId: target === null ? "" : target.ref.executionId,
      abort,
      settled
    };
    let fenced = false;
    this.live.add(turn);
    try {
      if (outerSignal !== undefined) {
        if (outerSignal.aborted) {
          abort.abort();
        } else {
          outerSignal.addEventListener("abort", () => abort.abort(), { once: true });
        }
      }
      if (target !== null) {
        const snapshot = target.controller.snapshot(target.ref);
        if (snapshot.state === "running" && !snapshot.quarantined) {
          target.controller.beginAttempt(target.ref);
          fenced = true;
        }
      }
      return await run(abort.signal);
    } finally {
      this.live.delete(turn);
      markSettled();
      if (fenced && target !== null) {
        await target.controller.endAttempt(target.ref);
      }
    }
  }

  async terminate(target: FactoryExecutionControlRef): Promise<void> {
    const active = this.resolveTarget();
    const strict =
      active !== null &&
      active.ref.runId === target.runId &&
      active.ref.executionId === target.executionId;
    const matches: LiveFactoryTurn[] = [];
    for (const turn of this.live) {
      if (turn.runId !== target.runId) {
        continue;
      }
      if (strict && turn.executionId !== target.executionId) {
        continue;
      }
      matches.push(turn);
    }
    for (const turn of matches) {
      turn.abort.abort();
    }
    await Promise.all(matches.map((turn) => turn.settled));
  }

  abortAll(): void {
    for (const turn of this.live) {
      turn.abort.abort();
    }
  }
}

class FencedAgentTurnHost implements AgentTurnHost {
  private readonly inner: AgentTurnHost;
  private readonly fencing: FactoryTurnFencing;
  private readonly runId: string;

  constructor(inner: AgentTurnHost, fencing: FactoryTurnFencing, runId: string) {
    this.inner = inner;
    this.fencing = fencing;
    this.runId = runId;
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    return this.fencing.runTurn(this.runId, request.signal, (signal) =>
      this.inner.runTurn({ ...request, signal })
    );
  }

  async dispose(): Promise<void> {
    await this.inner.dispose();
  }
}

function sameExecutablePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left).replaceAll("\\", "/");
  const normalizedRight = resolve(right).replaceAll("\\", "/");
  if (process.platform === "win32") {
    return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
  }
  return normalizedLeft === normalizedRight;
}

function quoteArg(arg: string): string {
  return /\s/.test(arg) ? JSON.stringify(arg) : arg;
}

interface PreparedRun {
  workspace: GitWorkspaceHost;
  gate: GateRunner;
  coordinator: FactoryCoordinator;
}

type FactoryTurnActivityObserver = (
  activity: FactoryTurnActivity,
  event: "started" | "completed" | "failed"
) => void;

class PiAgentTurnHost implements AgentTurnHost {
  private readonly piHost: PiFactoryAgentHost;
  private readonly resolveModelId: (role: RoleName) => string;
  private readonly onActivity: FactoryTurnActivityObserver;
  private readonly contextWindow: number | null;

  constructor(
    piHost: PiFactoryAgentHost,
    resolveModelId: (role: RoleName) => string,
    onActivity: FactoryTurnActivityObserver,
    contextWindow: number | null
  ) {
    this.piHost = piHost;
    this.resolveModelId = resolveModelId;
    this.onActivity = onActivity;
    this.contextWindow = contextWindow;
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const piHost = this.piHost;
    const modelId = this.resolveModelId(request.role);
    const started: FactoryTurnActivity = {
      role: request.role,
      modelId,
      phase: "running",
      startedAt: Date.now(),
      finishedAt: null,
      contextWindow: this.contextWindow,
      contextTokens: null,
      usedTokens: null
    };
    this.onActivity(started, "started");
    let turnUsage: FactoryAgentTurnUsage | null = null;
    try {
      const result = await runAdmitted(modelId, async () => {
        const turn = await piHost.runTurn({
          role: request.role,
          workspacePath: request.worktreePath,
          prompt: request.prompt,
          ...(request.writeScope !== undefined ? { writeScope: request.writeScope } : {}),
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {})
        });
        turnUsage = turn.usage;
        return {
          role: request.role,
          turnSessionId: turn.sessionId ?? null,
          response: turn.response,
          usage: turn.usage
        };
      });
      if (turnUsage !== null) {
        if (
          typeof turnUsage.inputTokens === "number" ||
          typeof turnUsage.outputTokens === "number"
        ) {
          started.usedTokens =
            (typeof turnUsage.inputTokens === "number" ? turnUsage.inputTokens : 0) +
            (typeof turnUsage.outputTokens === "number" ? turnUsage.outputTokens : 0);
        }
        if (typeof turnUsage.contextTokens === "number") {
          started.contextTokens = turnUsage.contextTokens;
        }
      }
      this.onActivity(started, "completed");
      return result;
    } catch (error) {
      this.onActivity(started, "failed");
      throw error;
    }
  }

  async dispose(): Promise<void> {
    await this.piHost.dispose();
  }
}

export class FactoryHostService {
  private readonly options: FactoryHostServiceOptions;
  private readonly endpoint: string | undefined;
  private store: FactorySqliteStore | undefined;
  private readonly preparedRuns = new Map<string, PreparedRun>();
  private readonly preparingRuns = new Map<string, Promise<PreparedRun>>();
  private sharedAgentHost: PiFactoryAgentHost | undefined;
  private readonly agentHosts = new Map<string, AgentTurnHost>();
  private activeExecution: FactoryExecutionRef | null = null;
  private executionQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly nativeDialogs: FactoryNativeDialogs;
  private readonly turnFencing: FactoryTurnFencing;
  private readonly executionControls = new Map<string, FactoryExecutionController>();
  private readonly queryWorkspaces = new Map<string, Promise<GitWorkspaceHost>>();
  private readonly activeTurnActivities = new Map<string, FactoryTurnActivity[]>();
  private readonly lastTurnActivities = new Map<string, FactoryTurnActivity>();
  private readonly startupRecoveryPromise: Promise<void>;
  private startupRecoverySettled = false;
  private startupRecoveryError: string | undefined;

  constructor(options: FactoryHostServiceOptions) {
    if (!options || typeof options !== "object") {
      throw new FactoryHostError("factory host options must be an object");
    }
    if (typeof options.databasePath !== "string" || options.databasePath.length === 0) {
      throw new FactoryHostError("databasePath must be a non-empty string");
    }
    if (typeof options.agentDir !== "string" || options.agentDir.length === 0) {
      throw new FactoryHostError("agentDir must be a non-empty string");
    }
    if (
      options.modelId !== undefined &&
      (typeof options.modelId !== "string" || options.modelId.trim().length === 0)
    ) {
      throw new FactoryHostError("modelId must be a non-empty string");
    }
    if (options.endpoint !== undefined && typeof options.endpoint !== "string") {
      throw new FactoryHostError("endpoint must be a string");
    }
    if (
      options.contextWindow !== undefined &&
      (
        typeof options.contextWindow !== "number" ||
        !Number.isFinite(options.contextWindow) ||
        options.contextWindow <= 0
      )
    ) {
      throw new FactoryHostError("contextWindow must be a positive finite number");
    }
    this.options = options;
    this.endpoint =
      options.endpoint === undefined ? undefined : normalizeLocalOpenAIBaseUrl(options.endpoint);
    this.nativeDialogs = options.nativeDialogs ?? electronNativeDialogs;
    this.turnFencing = new FactoryTurnFencing(() => this.resolveTurnTarget());
    this.startupRecoveryPromise = this.runStartupRecovery();
    void this.startupRecoveryPromise.catch(() => undefined);
  }

  get activeExecutionId(): string | null {
    return this.activeExecution === null ? null : this.activeExecution.executionId;
  }

  private database(): FactorySqliteStore {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    this.store ??= FactorySqliteStore.open(this.options.databasePath);
    return this.store;
  }

  private agentHostFor(runId: string, roles: readonly RoleSettings[]): AgentTurnHost {
    const existing = this.agentHosts.get(runId);
    if (existing !== undefined) {
      return existing;
    }
    const endpoint = this.endpoint;
    const modelId = this.options.modelId;
    if (endpoint === undefined || modelId === undefined) {
      throw new FactoryHostError(
        "the factory model connection is not configured; agent turns cannot start"
      );
    }
    this.sharedAgentHost ??= new PiFactoryAgentHost({
      agentDir: this.options.agentDir,
      localModel: { baseUrl: endpoint, modelId },
      ...(this.options.permissionPolicy !== undefined
        ? { permissionPolicy: this.options.permissionPolicy }
        : {}),
      ...(this.options.networkMode !== undefined ? { networkMode: this.options.networkMode } : {}),
      ...(this.options.roleInstructions !== undefined
        ? { roleInstructions: this.options.roleInstructions }
        : {}),
      ...(this.options.defaultTurnTimeoutMs !== undefined
        ? { defaultTurnTimeoutMs: this.options.defaultTurnTimeoutMs }
        : {})
    });
    const inner = new PiAgentTurnHost(
      this.sharedAgentHost,
      (role) => {
        const settings = roles.find((candidate) => candidate.role === role);
        if (settings === undefined) {
          throw new FactoryHostError(`run "${runId}" has no model configuration for role "${role}"`);
        }
        return settings.modelId;
      },
      (activity, event) => {
        if (event === "started") {
          const running = this.activeTurnActivities.get(runId) ?? [];
          running.push(activity);
          this.activeTurnActivities.set(runId, running);
          return;
        }
        const running = this.activeTurnActivities.get(runId) ?? [];
        const index = running.indexOf(activity);
        if (index >= 0) {
          running.splice(index, 1);
        } else {
          running.push(activity);
        }
        if (running.length === 0) {
          this.activeTurnActivities.delete(runId);
        }
        this.lastTurnActivities.set(runId, {
          ...activity,
          phase: event,
          finishedAt: Date.now()
        });
      },
      this.options.contextWindow ?? null
    );
    const host = new FencedAgentTurnHost(inner, this.turnFencing, runId);
    this.agentHosts.set(runId, host);
    return host;
  }

  private resolveTurnTarget(): FactoryTurnTarget | null {
    const active = this.activeExecution;
    if (active === null) {
      return null;
    }
    const controller = this.executionControls.get(active.runId);
    if (controller === undefined) {
      return null;
    }
    return { controller, ref: { runId: active.runId, executionId: active.executionId } };
  }

  private controlFor(runId: string): FactoryExecutionController {
    const existing = this.executionControls.get(runId);
    if (existing !== undefined) {
      return existing;
    }
    const controller = new FactoryExecutionController({
      termination: this.turnFencing,
      ...(this.options.terminationTimeoutMs !== undefined
        ? { terminationTimeoutMs: this.options.terminationTimeoutMs }
        : {})
    });
    this.executionControls.set(runId, controller);
    return controller;
  }

  private startupRecoveryFor(store: FactorySqliteStore): FactoryStartupRecovery {
    return new FactoryStartupRecovery({
      store,
      termination: this.turnFencing,
      ...(this.options.terminationTimeoutMs !== undefined
        ? { terminationTimeoutMs: this.options.terminationTimeoutMs }
        : {})
    });
  }

  private async ensureStartupReconciled(): Promise<void> {
    if (!this.startupRecoverySettled) {
      await this.startupRecoveryPromise;
    }
    if (this.startupRecoveryError !== undefined) {
      throw new FactoryHostError(`factory startup recovery failed: ${this.startupRecoveryError}`);
    }
  }

  private async runStartupRecovery(): Promise<void> {
    const recoveredRuns: string[] = [];
    const blockedRuns: Array<{ runId: string; blockers: string[] }> = [];
    try {
      const recovery = this.startupRecoveryFor(this.database());
      const scan = await recovery.scan();
      for (const run of scan.interruptedRuns) {
        const result = await recovery.recoverRun(run.runId);
        if (result.complete) {
          recoveredRuns.push(run.runId);
          this.executionControls.delete(run.runId);
        } else {
          blockedRuns.push({ runId: run.runId, blockers: result.blockers });
        }
      }
    } catch (caught) {
      this.startupRecoveryError = caught instanceof Error ? caught.message : String(caught);
    }
    this.startupRecoverySettled = true;
    try {
      factoryStartupRecoveryObserver?.({
        recoveredRuns,
        blockedRuns,
        error: this.startupRecoveryError ?? null
      });
    } catch {
      factoryStartupRecoveryObserver = undefined;
    }
  }

  async scanInterruptedRuns(): Promise<FactoryRecoveryScan> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    await this.ensureStartupReconciled();
    return this.startupRecoveryFor(this.database()).scan();
  }

  async recoverRun(runId: string): Promise<FactoryRunRecoveryResult> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    if (typeof runId !== "string" || runId.trim().length === 0) {
      throw new FactoryHostError("recovery requires a non-empty runId");
    }
    await this.ensureStartupReconciled();
    const store = this.database();
    const entry = store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryHostError(`unknown run "${runId}"`);
    }
    const controller = this.executionControls.get(runId);
    const quarantined = controller !== undefined && controller.isQuarantined(runId);
    if (!entry.interrupted && !quarantined) {
      throw new FactoryHostError(
        `run "${runId}" is neither interrupted nor quarantined; explicit recovery is not required`
      );
    }
    const result = await this.startupRecoveryFor(store).recoverRun(runId);
    if (result.complete) {
      this.executionControls.delete(runId);
      const active = this.activeExecution;
      if (active !== null && active.runId === runId) {
        const coordinator = this.preparedRuns.get(runId)?.coordinator;
        if (coordinator !== undefined && coordinator.activeExecutionId === active.executionId) {
          coordinator.endExecution(active.executionId);
        }
        this.activeExecution = null;
      }
    }
    return result;
  }

  private async buildPreparedRun(runId: string): Promise<PreparedRun> {
    const store = this.database();
    const binding = store.getRunBinding(runId);
    const workspace = await GitWorkspaceHost.open({
      privateRoot: binding.workspaceRoot,
      resultRef: binding.resultRef
    });
    const gate = await GateRunner.create({
      repositoryPath: workspace.repositoryPath,
      inspectionRoot: join(binding.workspaceRoot, "inspection")
    });
    for (const check of binding.checks) {
      if (check.kind !== "command") {
        continue;
      }
      if (!Array.isArray(check.argv) || check.argv.length === 0) {
        throw new FactoryHostError(
          `command check "${check.id}" has no approved argv; the gate registry cannot be prepared`
        );
      }
      gate.registerCommand({
        id: check.id,
        description: check.description,
        argv: check.argv,
        ...(check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {})
      });
    }
    const registered = new Set(gate.registeredCheckIds());
    for (const record of await readApprovedChecks(binding.workspaceRoot)) {
      const check = record.check;
      if (check.kind !== "command" || registered.has(check.id)) {
        continue;
      }
      if (!Array.isArray(check.argv) || check.argv.length === 0) {
        continue;
      }
      gate.registerCommand({
        id: check.id,
        description: check.description,
        argv: check.argv,
        ...(check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {})
      });
    }
    const coordinator = new FactoryCoordinator(
      store,
      workspace,
      gate,
      this.agentHostFor(runId, binding.roles)
    );
    return { workspace, gate, coordinator };
  }

  private async queryWorkspaceFor(runId: string): Promise<GitWorkspaceHost> {
    const cached = this.queryWorkspaces.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const binding = this.database().getRunBinding(runId);
    const opening = GitWorkspaceHost.open({
      privateRoot: binding.workspaceRoot,
      resultRef: binding.resultRef
    });
    this.queryWorkspaces.set(runId, opening);
    try {
      return await opening;
    } catch (error) {
      this.queryWorkspaces.delete(runId);
      throw error;
    }
  }

  private async prepare(runId: string): Promise<PreparedRun> {
    const cached = this.preparedRuns.get(runId) ?? this.preparingRuns.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const building = this.buildPreparedRun(runId);
    this.preparingRuns.set(runId, building);
    try {
      const prepared = await building;
      this.preparedRuns.set(runId, prepared);
      return prepared;
    } finally {
      this.preparingRuns.delete(runId);
    }
  }

  private requireActiveExecution(runId: string, executionId: string): void {
    const active = this.activeExecution;
    if (active === null) {
      throw new FactoryHostError(
        "no factory execution is active; start an execution before issuing operations"
      );
    }
    if (active.runId !== runId || active.executionId !== executionId) {
      throw new FactoryHostError(
        `execution "${executionId}" does not match the active execution for run "${runId}"`
      );
    }
  }

  private assertSequence(runId: string, expectedSequence: number): number {
    if (!Number.isInteger(expectedSequence) || expectedSequence < 0) {
      throw new FactoryHostError("expectedSequence must be a non-negative integer");
    }
    const current = this.database().sequence(runId);
    if (current !== expectedSequence) {
      throw new StaleSequenceError(current);
    }
    return current;
  }

  private async withExecutionLock<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.executionQueue;
    let release!: () => void;
    this.executionQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }

  async startExecution(runId: string): Promise<FactoryExecutionRef> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    await this.ensureStartupReconciled();
    const prepared = await this.prepare(runId);
    if (this.activeExecution !== null) {
      throw new FactoryHostError(
        `execution "${this.activeExecution.executionId}" is already active; end it before starting a new one`
      );
    }
    const controller = this.controlFor(runId);
    const controlRef = controller.startExecution(runId);
    try {
      prepared.coordinator.startExecution(controlRef.executionId);
    } catch (error) {
      this.executionControls.delete(runId);
      throw error;
    }
    this.activeExecution = { runId, executionId: controlRef.executionId };
    return { ...this.activeExecution };
  }

  async endExecution(executionId: string): Promise<void> {
    const active = this.activeExecution;
    if (active === null) {
      throw new FactoryHostError("no factory execution is active");
    }
    if (active.executionId !== executionId) {
      throw new FactoryHostError(
        `execution "${executionId}" does not match the active execution "${active.executionId}"`
      );
    }
    await this.withExecutionLock(async () => {
      const current = this.activeExecution;
      if (current === null || current.executionId !== executionId) {
        return;
      }
      const controller = this.executionControls.get(current.runId);
      if (controller !== undefined) {
        const snapshot = controller.snapshot({ runId: current.runId, executionId });
        if (snapshot.state !== "stopped") {
          await controller.requestControl({ runId: current.runId, executionId }, "cancel");
        }
      }
      const prepared = await this.prepare(current.runId);
      prepared.coordinator.endExecution(executionId);
      this.activeExecution = null;
      this.executionControls.delete(current.runId);
    });
  }

  async plan(input: FactoryPlanRequest): Promise<PlanningInitiation> {
    const { runId, executionId, mode, expectedSequence } = input;
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      return prepared.coordinator.initiatePlanning(executionId, runId, mode, expectedSequence);
    });
  }

  async submitOwnerPlan(input: FactoryOwnerPlanRequest): Promise<OwnerPlanSubmission> {
    const { runId, executionId, plan, expectedSequence } = input;
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      return prepared.coordinator.submitOwnerPlan(executionId, runId, plan, expectedSequence);
    });
  }

  async proposeOwnerPlanRevision(
    input: FactoryOwnerPlanRequest
  ): Promise<OwnerPlanRevisionProposal> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const { runId, executionId, plan, expectedSequence } = input;
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      return prepared.coordinator.proposeOwnerPlanRevision(
        executionId,
        runId,
        plan,
        expectedSequence
      );
    });
  }

  async acceptPlanRevision(input: FactoryOperationRef): Promise<PlanRevisionAcceptance> {
    const { runId, executionId, expectedSequence } = input;
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      return prepared.coordinator.acceptOwnerPlanRevision(executionId, runId, expectedSequence);
    });
  }

  async step(input: FactoryStepRequest): Promise<TaskStepResult> {
    const { runId, executionId, expectedSequence } = input;
    const taskId = input.taskId ?? null;
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      return prepared.coordinator.runStep(executionId, runId, taskId, expectedSequence);
    });
  }

  async retry(input: FactoryRetryRequest): Promise<TaskStepResult> {
    const { runId, executionId, taskId, expectedSequence } = input;
    if (typeof taskId !== "string" || taskId.trim().length === 0) {
      throw new FactoryHostError("retry requires a non-empty taskId");
    }
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      return prepared.coordinator.runStep(executionId, runId, taskId, expectedSequence);
    });
  }

  async run(input: FactoryRunRequest): Promise<ContinuousRunResult> {
    const { runId, executionId, expectedSequence } = input;
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      const coordinator = prepared.coordinator;
      return input.stepBound === undefined
        ? coordinator.runContinuous(executionId, runId)
        : coordinator.runContinuous(executionId, runId, input.stepBound);
    });
  }

  async control(input: FactoryControlRequest): Promise<FactoryExecutionSnapshot> {
    const { runId, executionId, expectedSequence, request } = input;
    if (
      request !== "pause" &&
      request !== "resume" &&
      request !== "stop" &&
      request !== "cancel"
    ) {
      throw new FactoryHostError(`unknown execution control request "${String(request)}"`);
    }
    this.requireActiveExecution(runId, executionId);
    const controller = this.executionControls.get(runId);
    if (controller === undefined) {
      throw new FactoryHostError(`no fenced execution control is registered for run "${runId}"`);
    }
    this.assertSequence(runId, expectedSequence);
    const prepared = await this.prepare(runId);
    const coordinator = prepared.coordinator;
    const ref: FactoryExecutionControlRef = { runId, executionId };
    if (request === "resume") {
      const resumed = coordinator.requestControl(executionId, "resume");
      const snapshot = controller.snapshot(ref);
      return {
        runId,
        executionId,
        state:
          resumed.control === "run"
            ? "running"
            : resumed.control === "paused"
              ? "paused"
              : "stopped",
        activeAttempts: snapshot.activeAttempts,
        pendingControl: snapshot.pendingControl,
        lockRetained: snapshot.lockRetained,
        quarantined: snapshot.quarantined,
        terminationFailure: snapshot.terminationFailure
      };
    }
    const snapshot = await controller.requestControl(ref, request);
    coordinator.requestControl(executionId, request === "pause" ? "pause" : "stop");
    if (request === "cancel" && snapshot.state === "stopped") {
      coordinator.endExecution(executionId);
      if (this.activeExecution !== null && this.activeExecution.executionId === executionId) {
        this.activeExecution = null;
      }
      this.executionControls.delete(runId);
    }
    return snapshot;
  }

  async acceptTask(input: FactoryAcceptanceRequest): Promise<OwnerAcceptanceRecord> {
    const { runId, executionId, taskId, expectedSequence } = input;
    if (typeof taskId !== "string" || taskId.trim().length === 0) {
      throw new FactoryHostError("acceptance requires a non-empty taskId");
    }
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      return prepared.coordinator.recordOwnerAcceptance(executionId, runId, taskId, expectedSequence);
    });
  }

  async registerApprovedCheck(
    input: FactoryCheckRegistrationRequest
  ): Promise<FactoryCheckRegistrationResult> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const { runId, executionId, expectedSequence, checkId, argv, description, timeoutMs } = input;
    if (typeof checkId !== "string" || checkId.trim().length === 0 || checkId.length > MAX_CHECK_ID_LENGTH) {
      throw new FactoryHostError("checkId must be a bounded non-empty string");
    }
    if (typeof description !== "string" || description.trim().length === 0 || description.length > MAX_CHECK_DESCRIPTION_LENGTH) {
      throw new FactoryHostError("check description must be a bounded non-empty string");
    }
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      argv.length > MAX_CHECK_ARG_COUNT ||
      argv.some((arg) => typeof arg !== "string" || arg.length === 0 || arg.length > MAX_CHECK_ARG_LENGTH)
    ) {
      throw new FactoryHostError("check argv must be a bounded array of non-empty strings");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new FactoryHostError("check timeoutMs must be a positive integer");
    }
    this.requireActiveExecution(runId, executionId);
    const store = this.database();
    this.assertSequence(runId, expectedSequence);
    const state = store.state(runId);
    if (state.config !== null || Object.keys(state.tasks).length > 0) {
      throw new FactoryHostError(
        `the approved check registry of run "${runId}" is immutable after planning`
      );
    }
    const policy = this.options.permissionPolicy;
    if (policy !== undefined && resolvePermissionEffect(policy, "shell.dangerous") === "deny") {
      throw new FactoryHostError(
        "the effective permission policy denies shell command execution; the check cannot be approved"
      );
    }
    const binding = store.getRunBinding(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      const selected = await this.nativeDialogs.pickExecutable();
      if (selected === null) {
        throw new FactoryHostError(
          "the native executable selection was cancelled; the check approval failed closed"
        );
      }
      const selectedPath = resolve(selected);
      if (!isAbsolute(selectedPath)) {
        throw new FactoryHostError("the natively selected executable path is not absolute");
      }
      const proposedExecutable = argv[0] as string;
      if (!sameExecutablePath(proposedExecutable, selectedPath)) {
        throw new FactoryHostError(
          "the proposed check executable does not match the natively selected executable"
        );
      }
      const check: CheckDefinition = {
        id: checkId,
        description,
        kind: "command",
        argv: [selectedPath, ...argv.slice(1)],
        timeoutMs
      };
      try {
        validateCheckDefinition(check);
      } catch (error) {
        throw new FactoryHostError(
          error instanceof Error ? error.message : String(error)
        );
      }
      if (binding.checks.some((existing) => existing.id === check.id)) {
        throw new FactoryHostError(`check id "${check.id}" is already defined for this run`);
      }
      const existing = await readApprovedChecks(binding.workspaceRoot);
      if (existing.some((record) => record.check.id === check.id)) {
        throw new FactoryHostError(`check id "${check.id}" is already approved for this run`);
      }
      const detail = [
        `check id: ${check.id}`,
        `invocation: ${check.argv.map(quoteArg).join(" ")}`,
        `description: ${check.description}`,
        `timeout: ${check.timeoutMs} ms`
      ].join("\n");
      const confirmed = await this.nativeDialogs.confirmInvocation(
        "Approve this factory verification command?",
        detail
      );
      if (!confirmed) {
        throw new FactoryHostError(
          "the full-invocation confirmation was denied; the check approval failed closed"
        );
      }
      this.assertSequence(runId, expectedSequence);
      const latest = store.state(runId);
      if (latest.config !== null || Object.keys(latest.tasks).length > 0) {
        throw new FactoryHostError(
          `the approved check registry of run "${runId}" is immutable after planning`
        );
      }
      const record: ApprovedCheckRecord = { check, approvedAt: Date.now() };
      await appendApprovedCheck(binding.workspaceRoot, record);
      const prepared = this.preparedRuns.get(runId);
      if (prepared !== undefined) {
        prepared.gate.registerCommand({
          id: check.id,
          description: check.description,
          argv: check.argv,
          timeoutMs: check.timeoutMs
        });
      }
      return { runId, check, approvedAt: record.approvedAt };
    });
  }

  async upsertWorkerProfile(input: FactoryWorkerUpsertRequest): Promise<FactoryWorkerUpsertResult> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const { runId, executionId, expectedSequence, profile } = input;
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      throw new FactoryHostError("a worker profile upsert requires a profile object");
    }
    this.requireActiveExecution(runId, executionId);
    const store = this.database();
    const event: FactoryEvent = {
      kind: "worker_profile_upserted",
      profile: {
        id: profile.id,
        name: profile.name,
        role: profile.role,
        modelId: profile.modelId,
        instructions: profile.instructions ?? null
      }
    };
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      store.append(runId, [event], expectedSequence);
      const worker = store.state(runId).workers[profile.id];
      if (worker === undefined) {
        throw new FactoryHostError(`worker profile "${profile.id}" was not journaled`);
      }
      return {
        runId,
        worker: {
          id: worker.id,
          name: worker.name,
          role: worker.role,
          modelId: worker.modelId,
          instructions: worker.instructions
        },
        sequence: store.sequence(runId)
      };
    });
  }

  async assignTaskWorker(input: FactoryWorkerAssignRequest): Promise<FactoryWorkerAssignmentResult> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const { runId, executionId, expectedSequence, taskId } = input;
    if (typeof taskId !== "string" || taskId.trim().length === 0) {
      throw new FactoryHostError("worker assignment requires a non-empty taskId");
    }
    const workerId = input.workerId ?? null;
    if (workerId !== null && (typeof workerId !== "string" || workerId.trim().length === 0)) {
      throw new FactoryHostError(
        "worker assignment requires a non-empty workerId or an explicit unassignment"
      );
    }
    this.requireActiveExecution(runId, executionId);
    const store = this.database();
    const event: FactoryEvent =
      workerId === null
        ? { kind: "task_worker_unassigned", taskId }
        : { kind: "task_worker_assigned", taskId, workerId };
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      store.append(runId, [event], expectedSequence);
      return { runId, taskId, workerId, sequence: store.sequence(runId) };
    });
  }

  async listApprovedChecks(runId: string): Promise<ApprovedCheckRecord[]> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const store = this.database();
    const binding = store.getRunBinding(runId);
    return readApprovedChecks(binding.workspaceRoot);
  }

  async listRunDocuments(runId: string): Promise<FactoryRunDocumentListing[]> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    if (typeof runId !== "string" || runId.trim().length === 0 || runId.length > 256) {
      throw new FactoryHostError("the document listing requires a bounded run id");
    }
    const binding = this.database().getRunBinding(runId);
    const documentStore = new FactoryDocumentStore(join(binding.workspaceRoot, "documents"));
    const records = await documentStore.listDocuments();
    return records.map((record) => ({
      id: record.id,
      name: record.name,
      role: record.role,
      format: record.format,
      digest: record.digest,
      byteLength: record.byteLength
    }));
  }

  async listRunSnapshots(): Promise<FactoryRunSnapshot[]> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const store = this.database();
    return store.listRuns().map((entry) => {
      const state = store.state(entry.id);
      return {
        id: entry.id,
        name: entry.name,
        objective: entry.objective,
        totalTokenBudget: entry.totalTokenBudget,
        maxSteps: entry.maxSteps,
        draft: entry.draft,
        interrupted: entry.interrupted,
        sequence: store.sequence(entry.id),
        planned: state.config !== null,
        roles: state.roles.map((role) => ({
          role: role.role,
          modelId: role.modelId,
          maxTokensPerTurn: role.maxTokensPerTurn,
          maxAttempts: role.maxAttempts,
          timeoutMs: role.timeoutMs
        })),
        workers: Object.values(state.workers).map((worker) => ({
          id: worker.id,
          name: worker.name,
          role: worker.role,
          modelId: worker.modelId,
          instructions: worker.instructions
        })),
        tasks: Object.values(state.tasks).map((task) => ({
          id: task.node.id,
          title: task.node.title,
          instruction: task.node.instruction,
          writeScope: [...task.node.writeScope],
          dependsOn: [...task.node.dependsOn],
          checkIds: [...task.node.checkIds],
          maxAttempts: task.node.maxAttempts,
          status: task.status,
          attemptCount: task.attemptCount,
          currentAttemptId: task.currentAttemptId,
          lastAttemptId: task.lastAttemptId,
          assignedWorkerId: state.assignments[task.node.id] ?? null
        })),
        tokenUsage: state.tokenUsage,
        tokenOverrun: state.tokenOverrun,
        pendingPlanRevision: state.replanProposal !== null
      };
    });
  }

  async listCandidateRevisions(runId: string): Promise<FactoryCandidateSnapshot[]> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const state = this.database().state(runId);
    return Object.values(state.candidates).map((candidate) => ({
      taskId: candidate.taskId,
      attemptId: candidate.attemptId,
      revision: candidate.revision,
      files: [...candidate.files],
      workerId: candidate.workerId,
      workerName: candidate.workerName
    }));
  }

  async getCandidateFileDiff(runId: string, attemptId: string, filePath: string): Promise<FactoryCandidateDiff> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    if (typeof runId !== "string" || runId.trim().length === 0 || runId.length > 256) {
      throw new FactoryHostError("a candidate diff requires a bounded run id");
    }
    if (typeof attemptId !== "string" || attemptId.trim().length === 0 || attemptId.length > 256) {
      throw new FactoryHostError("a candidate diff requires a bounded attempt id");
    }
    const state = this.database().state(runId);
    const candidate = state.candidates[attemptId];
    if (candidate === undefined || candidate.attemptId !== attemptId) {
      throw new FactoryHostError(
        `no sealed candidate is journaled for attempt "${attemptId}" of run "${runId}"`
      );
    }
    if (
      typeof filePath !== "string" ||
      !isNormalizedRelativePath(filePath) ||
      filePath.length > 32_768 ||
      !candidate.files.includes(filePath)
    ) {
      throw new FactoryHostError(
        `"${String(filePath)}" is not a file of the sealed candidate for attempt "${attemptId}"`
      );
    }
    const workspace = await this.queryWorkspaceFor(runId);
    const diff = await workspace.candidateDiff(candidate.revision, filePath);
    return {
      runId,
      taskId: candidate.taskId,
      attemptId,
      revision: candidate.revision,
      path: filePath,
      diff
    };
  }

  async getExecutionActivity(runId: string): Promise<FactoryExecutionActivity> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    if (typeof runId !== "string" || runId.trim().length === 0 || runId.length > 256) {
      throw new FactoryHostError("the execution activity requires a bounded run id");
    }
    const store = this.database();
    const entry = store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryHostError(`unknown run "${runId}"`);
    }
    const state = store.state(runId);
    let executionId: string | null = null;
    let control: FactoryExecutionActivity["control"] = null;
    let activeAttempts: number | null = null;
    let quarantined = false;
    const active = this.activeExecution;
    if (active !== null && active.runId === runId) {
      executionId = active.executionId;
      const controller = this.executionControls.get(runId);
      if (controller !== undefined) {
        const snapshot = controller.snapshot({ runId, executionId: active.executionId });
        control = snapshot.state;
        activeAttempts = snapshot.activeAttempts;
        quarantined = snapshot.quarantined;
      }
    }
    return {
      runId,
      executionId,
      control,
      activeAttempts,
      quarantined,
      activeTurns: [...(this.activeTurnActivities.get(runId) ?? [])],
      lastTurn: this.lastTurnActivities.get(runId) ?? null,
      tokenUsage: state.tokenUsage,
      tokenOverrun: state.tokenOverrun,
      reservations: store.listReservations(runId)
    };
  }

  async getOwnerDecisions(runId: string): Promise<FactoryOwnerDecisionSnapshot> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    if (typeof runId !== "string" || runId.trim().length === 0 || runId.length > 256) {
      throw new FactoryHostError("the owner decision state requires a bounded run id");
    }
    const store = this.database();
    const entry = store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryHostError(`unknown run "${runId}"`);
    }
    const state = store.state(runId);
    const acceptanceHoldTasks: FactoryAcceptanceHoldSnapshot[] = [];
    for (const [taskId, task] of Object.entries(state.tasks)) {
      const attemptId = task.currentAttemptId;
      if (attemptId === null) {
        continue;
      }
      const candidate = state.candidates[attemptId];
      if (candidate === undefined) {
        continue;
      }
      if (deriveAcceptancePhase(state, taskId) !== "acceptance_hold") {
        continue;
      }
      acceptanceHoldTasks.push({
        taskId,
        attemptId,
        revision: candidate.revision,
        manualCheckIds: task.node.checkIds.filter(
          (checkId) => state.checks.find((check) => check.id === checkId)?.kind === "manual"
        )
      });
    }
    return {
      runId,
      sequence: store.sequence(runId),
      interrupted: entry.interrupted,
      pendingPlanRevision:
        state.replanProposal === null
          ? null
          : { taskIds: state.replanProposal.map((task) => task.id) },
      acceptanceHoldTasks,
      uncertainReservations: store.listReservations(runId).filter(
        (reservation) => reservation.status === "uncertain"
      )
    };
  }

  async handoffIntegratedTask(input: FactoryHandoffRequest): Promise<FactoryHandoffResult> {
    if (this.disposed) {
      throw new FactoryHostError("the factory host service is disposed");
    }
    const { runId, executionId, taskId, checkoutPath, expectedSequence } = input;
    if (typeof taskId !== "string" || taskId.trim().length === 0) {
      throw new FactoryHostError("handoff requires a non-empty taskId");
    }
    if (typeof checkoutPath !== "string" || checkoutPath.trim().length === 0) {
      throw new FactoryHostError("handoff requires a non-empty checkoutPath");
    }
    this.requireActiveExecution(runId, executionId);
    const store = this.database();
    this.assertSequence(runId, expectedSequence);
    const entry = store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryHostError(`unknown run "${runId}"`);
    }
    if (entry.interrupted) {
      throw new FactoryHostError(
        `run "${runId}" is flagged interrupted and requires explicit host recovery before handoff`
      );
    }
    const prepared = await this.prepare(runId);
    return this.withExecutionLock(async () => {
      this.assertSequence(runId, expectedSequence);
      const state = store.state(runId);
      const task = state.tasks[taskId];
      if (task === undefined) {
        throw new FactoryHostError(`unknown task "${taskId}"`);
      }
      if (task.status !== "integrated") {
        throw new FactoryHostError(
          `task "${taskId}" is "${task.status}"; only integrated tasks can be handed off`
        );
      }
      const attemptId = task.lastAttemptId;
      if (attemptId === null) {
        throw new FactoryHostError(`task "${taskId}" has no completed attempt`);
      }
      const candidate = state.candidates[attemptId];
      if (candidate === undefined) {
        throw new FactoryHostError(`attempt "${attemptId}" has no sealed candidate`);
      }
      const revision = await prepared.workspace.resultRevision();
      if (revision === null) {
        throw new FactoryHostError("the run has no integrated result revision to hand off");
      }
      const checkout = await assertGitWorktree(checkoutPath);
      const dirty = await dirtyCheckoutFiles(checkout, candidate.files);
      if (dirty.length > 0) {
        throw new FactoryHostError(
          `handoff refused because the relevant user files are dirty: ${dirty.join(", ")}`
        );
      }
      const detail = [
        `task: ${taskId}`,
        `revision: ${revision}`,
        `checkout: ${checkout}`,
        `files (${candidate.files.length}):`,
        ...candidate.files
      ].join("\n");
      const confirmed = await this.nativeDialogs.confirmHandoff(
        "Copy these factory changes into the project checkout?",
        detail
      );
      if (!confirmed) {
        throw new FactoryHostError(
          "the handoff confirmation was denied; the checkout was not modified"
        );
      }
      this.assertSequence(runId, expectedSequence);
      const latest = store.state(runId);
      const latestTask = latest.tasks[taskId];
      if (
        latestTask === undefined ||
        latestTask.status !== "integrated" ||
        latestTask.lastAttemptId !== attemptId
      ) {
        throw new FactoryHostError(
          `task "${taskId}" is no longer in the integrated state that was confirmed`
        );
      }
      const { copied, skipped } = await copyFilesIntoCheckout(
        checkout,
        prepared.workspace.repositoryPath,
        revision,
        candidate.files
      );
      return { runId, taskId, revision, copied, skipped };
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.turnFencing.abortAll();
    for (const host of this.agentHosts.values()) {
      await host.dispose();
    }
    this.agentHosts.clear();
    this.sharedAgentHost = undefined;
    this.preparedRuns.clear();
    this.preparingRuns.clear();
    this.queryWorkspaces.clear();
    this.activeTurnActivities.clear();
    this.lastTurnActivities.clear();
    this.executionControls.clear();
    this.activeExecution = null;
    const store = this.store;
    this.store = undefined;
    store?.close();
  }
}