import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { NetworkMode, PermissionPolicy } from "@kripl/core";
import { normalizeLocalOpenAIBaseUrl } from "@kripl/local-openai-provider";
import {
  FactoryCoordinator,
  FactorySqliteStore,
  GateRunner,
  GitWorkspaceHost,
  StaleSequenceError
} from "@kripl/factory-runtime";
import type {
  AgentTurnHost,
  AgentTurnRequest,
  AgentTurnResult,
  ContinuousRunResult,
  ExecutionControlRequest,
  ExecutionSnapshot,
  OwnerAcceptanceRecord,
  OwnerPlanSubmission,
  PlanRevisionAcceptance,
  PlanningInitiation,
  PlanningMode,
  RoleName,
  RoleSettings,
  TaskStepResult
} from "@kripl/factory-runtime";
import { PiFactoryAgentHost } from "@kripl/pi-adapter";
import type { FactoryAgentRole } from "@kripl/pi-adapter";
import { runAdmitted } from "../admission.js";

export class FactoryHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryHostError";
  }
}

export interface FactoryHostServiceOptions {
  databasePath: string;
  agentDir: string;
  endpoint: string;
  modelId: string;
  networkMode?: NetworkMode;
  permissionPolicy?: PermissionPolicy;
  roleInstructions?: Partial<Record<FactoryAgentRole, string>>;
  defaultTurnTimeoutMs?: number;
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
  request: ExecutionControlRequest;
}

export interface FactoryAcceptanceRequest extends FactoryOperationRef {
  taskId: string;
}

interface PreparedRun {
  workspace: GitWorkspaceHost;
  gate: GateRunner;
  coordinator: FactoryCoordinator;
}

class PiAgentTurnHost implements AgentTurnHost {
  private readonly piHost: PiFactoryAgentHost;
  private readonly resolveModelId: (role: RoleName) => string;

  constructor(piHost: PiFactoryAgentHost, resolveModelId: (role: RoleName) => string) {
    this.piHost = piHost;
    this.resolveModelId = resolveModelId;
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const piHost = this.piHost;
    return runAdmitted(this.resolveModelId(request.role), async () => {
      const result = await piHost.runTurn({
        role: request.role,
        workspacePath: request.worktreePath,
        prompt: request.prompt,
        ...(request.writeScope !== undefined ? { writeScope: request.writeScope } : {}),
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {})
      });
      return {
        role: request.role,
        turnSessionId: result.sessionId ?? null,
        response: result.response,
        usage: result.usage
      };
    });
  }

  async dispose(): Promise<void> {
    await this.piHost.dispose();
  }
}

export class FactoryHostService {
  private readonly options: FactoryHostServiceOptions;
  private readonly endpoint: string;
  private store: FactorySqliteStore | undefined;
  private readonly preparedRuns = new Map<string, PreparedRun>();
  private readonly preparingRuns = new Map<string, Promise<PreparedRun>>();
  private sharedAgentHost: PiFactoryAgentHost | undefined;
  private readonly agentHosts = new Map<string, PiAgentTurnHost>();
  private activeExecution: FactoryExecutionRef | null = null;
  private executionQueue: Promise<void> = Promise.resolve();
  private disposed = false;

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
    if (typeof options.modelId !== "string" || options.modelId.trim().length === 0) {
      throw new FactoryHostError("modelId must be a non-empty string");
    }
    this.options = options;
    this.endpoint = normalizeLocalOpenAIBaseUrl(options.endpoint);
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

  private agentHostFor(runId: string, roles: readonly RoleSettings[]): PiAgentTurnHost {
    const existing = this.agentHosts.get(runId);
    if (existing !== undefined) {
      return existing;
    }
    this.sharedAgentHost ??= new PiFactoryAgentHost({
      agentDir: this.options.agentDir,
      localModel: { baseUrl: this.endpoint, modelId: this.options.modelId },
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
    const host = new PiAgentTurnHost(this.sharedAgentHost, (role) => {
      const settings = roles.find((candidate) => candidate.role === role);
      if (settings === undefined) {
        throw new FactoryHostError(`run "${runId}" has no model configuration for role "${role}"`);
      }
      return settings.modelId;
    });
    this.agentHosts.set(runId, host);
    return host;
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
    const coordinator = new FactoryCoordinator(
      store,
      workspace,
      gate,
      this.agentHostFor(runId, binding.roles)
    );
    return { workspace, gate, coordinator };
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
    const prepared = await this.prepare(runId);
    if (this.activeExecution !== null) {
      throw new FactoryHostError(
        `execution "${this.activeExecution.executionId}" is already active; end it before starting a new one`
      );
    }
    const snapshot = prepared.coordinator.startExecution(randomUUID());
    this.activeExecution = { runId, executionId: snapshot.executionId };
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
      if (current === null) {
        return;
      }
      const prepared = await this.prepare(current.runId);
      prepared.coordinator.endExecution(executionId);
      this.activeExecution = null;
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

  async control(input: FactoryControlRequest): Promise<ExecutionSnapshot> {
    const { runId, executionId, expectedSequence, request } = input;
    if (request !== "pause" && request !== "resume" && request !== "stop") {
      throw new FactoryHostError(`unknown execution control request "${String(request)}"`);
    }
    this.requireActiveExecution(runId, executionId);
    const prepared = await this.prepare(runId);
    this.assertSequence(runId, expectedSequence);
    return prepared.coordinator.requestControl(executionId, request);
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

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const host of this.agentHosts.values()) {
      await host.dispose();
    }
    this.agentHosts.clear();
    this.sharedAgentHost = undefined;
    this.preparedRuns.clear();
    this.preparingRuns.clear();
    this.activeExecution = null;
    const store = this.store;
    this.store = undefined;
    store?.close();
  }
}