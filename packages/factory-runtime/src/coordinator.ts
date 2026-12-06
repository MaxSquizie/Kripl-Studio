import { randomUUID } from "node:crypto";
import type { FactoryEvent, FactoryGateEvidence, FactoryJudgeEvidence, FactoryModelLease, FactoryRole, FactoryStoredRun, FactoryTaskDefinition, FactoryTaskState, FactoryCoordinatorSettings, FactoryDocumentText, FactoryRoleSettings, FactoryWorkerProfile } from "@kripl/core";
import type { FactoryAgentTurnExecutor, FactoryTurnResult } from "./agent-turn.js";
import type { FactoryGateRunner } from "./gate-runner.js";
import type { FactoryGitWorkspace } from "./git-workspace.js";
import type { FactoryModelPool } from "./model-pool.js";
import type { FactorySqliteStore } from "./sqlite-store.js";
import type { FactoryDocumentStore } from "./document-store.js";
import { factoryWorkers, DEFAULT_FACTORY_WORKER_ID } from "./task-journal.js";
import { directorPrompt, judgePrompt, parseFactoryPlan, parseJudgeVerdict, workerPrompt } from "./role-contracts.js";

export type { FactoryRoleSettings, FactoryCoordinatorSettings } from "@kripl/core";

export interface FactoryCoordinatorResult {
  kind: "progress" | "blocked" | "completed";
  reason?: string;
  snapshot: FactoryStoredRun;
}

type Attempt = { taskId: string; attemptId: string };
type TurnOutcome = { result: FactoryTurnResult; accounted: boolean };
type Role = Extract<FactoryRole, "director" | "worker" | "judge">;

class Blocked extends Error {}

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export class FactoryCoordinator {
  private queue: Promise<void> = Promise.resolve();
  private readonly settings: FactoryCoordinatorSettings;

  constructor(
    private readonly runId: string,
    private readonly store: FactorySqliteStore,
    private readonly workspace: FactoryGitWorkspace,
    private readonly gate: FactoryGateRunner,
    private readonly models: FactoryModelPool,
    private readonly turns: FactoryAgentTurnExecutor,
    settings: FactoryCoordinatorSettings,
    private readonly documents?: FactoryDocumentStore
  ) {
    ensure(Number.isSafeInteger(settings.maxPlanRepairs) && settings.maxPlanRepairs >= 0 && settings.maxPlanRepairs <= 3, "Invalid plan repair limit");
    ensure(new Set(settings.approvedCheckIds).size === settings.approvedCheckIds.length, "Duplicate approved check ID");
    for (const role of ["director", "worker", "judge"] as const) {
      const config = settings.roles[role];
      ensure(Number.isSafeInteger(config.reservationTokens) && config.reservationTokens > 0 &&
        Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 && config.timeoutMs <= 30 * 60 * 1000, "Invalid role budget or timeout");
    }
    this.settings = structuredClone(settings);
    ensure(this.state().snapshot.definition.baseRevision === workspace.baseRevision, "Workspace does not match factory base");
  }

  proposePlan(): Promise<FactoryCoordinatorResult> {
    return this.serial(async () => {
      try {
        const run = this.state();
        ensure(run.snapshot.phase === "draft" && run.snapshot.tasks.length === 0, "Factory already has a plan");
        ensure(run.snapshot.definition.autonomy !== "strict-plan", "Strict plan requires an owner-supplied plan");
        const revision = await this.assertHead();
        const documentContext = await this.loadDocumentContext();
        let feedback: string | undefined;
        for (let attempt = 0; attempt <= this.settings.maxPlanRepairs; attempt++) {
          const outcome = await this.inspectTurn("director", revision, directorPrompt(run.snapshot.definition, this.settings.approvedCheckIds, feedback, documentContext, (run.snapshot.checks ?? []).map(({ id, description }) => ({ id, description }))));
          this.requireCompleted(outcome);
          let tasks: FactoryTaskDefinition[];
          try {
            tasks = parseFactoryPlan(outcome.result.text, run.snapshot.definition, this.settings.approvedCheckIds);
          } catch {
            feedback = "Output did not satisfy the JSON schema, path scope, check registry or dependency constraints.";
            continue;
          }
          this.append({ type: "tasks.added", tasks });
          if (run.snapshot.definition.autonomy === "autonomous") this.append({ type: "run.started" });
          return this.result("progress");
        }
        return this.result("blocked", "Director did not produce a valid plan within the repair limit");
      } catch (error) {
        if (error instanceof Blocked) return this.result("blocked", error.message);
        throw error;
      }
    });
  }

  submitOwnerPlan(text: string): Promise<FactoryStoredRun> {
    return this.serial(async () => {
      const run = this.state();
      ensure(run.snapshot.phase === "draft" && run.snapshot.tasks.length === 0, "Factory already has a plan");
      await this.assertHead();
      const tasks = parseFactoryPlan(text, run.snapshot.definition, this.settings.approvedCheckIds);
      return this.append({ type: "tasks.added", tasks });
    });
  }

  start(ownerApproved = false): Promise<FactoryStoredRun> {
    return this.serial(async () => {
      const run = this.state();
      ensure(run.snapshot.phase === "draft" && run.snapshot.tasks.length > 0, "Factory has no startable plan");
      ensure(run.snapshot.definition.autonomy === "autonomous" || ownerApproved, "Owner approval required");
      await this.assertHead();
      return this.append({ type: "run.started" });
    });
  }

  retry(taskId: string): Promise<FactoryStoredRun> {
    return this.serial(async () => {
      await this.assertHead();
      ensure(this.state().budget.uncertain === 0, "Unreconciled token reservations");
      return this.append({ type: "task.retried", taskId });
    });
  }

  step(): Promise<FactoryCoordinatorResult> {
    return this.serial(() => this.executeStep());
  }

  runUntilBlocked(maxSteps = 100, stopRequested: () => boolean = () => false): Promise<FactoryCoordinatorResult> {
    ensure(Number.isSafeInteger(maxSteps) && maxSteps > 0 && maxSteps <= 500, "Invalid step limit");
    return this.serial(async () => {
      for (let step = 0; step < maxSteps; step++) {
        if (stopRequested()) return this.result("blocked", "Execution stopped at task boundary");
        const result = await this.executeStep();
        if (result.kind !== "progress") return result;
      }
      return this.result("blocked", "Execution step limit reached");
    });
  }

  private async executeStep(): Promise<FactoryCoordinatorResult> {
    const run = this.state();
    if (run.snapshot.phase === "completed") return this.result("completed");
    if (run.snapshot.phase !== "running") return this.result("blocked", "Factory is not running");
    if (run.budget.uncertain > 0 || run.budget.reserved > 0) return this.result("blocked", "Outstanding token usage requires reconciliation");
    if (this.store.pendingIntegration(this.runId)) return this.result("blocked", "Pending Git integration requires reconciliation");
    if (run.snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status))) return this.result("blocked", "Interrupted task requires host reconciliation");
    await this.assertHead();
    if (run.snapshot.tasks.length > 0 && run.snapshot.tasks.every(task => task.status === "integrated")) {
      this.append({ type: "run.completed" });
      return this.result("completed");
    }
    const task = run.snapshot.tasks.find(task => task.status === "queued" && task.definition.dependencies.every(id =>
      run.snapshot.tasks.some(dep => dep.definition.id === id && dep.status === "integrated")));
    if (!task) {
      const rejected = run.snapshot.tasks.find(task => task.status === "rejected" && task.attempts < task.definition.maxAttempts);
      if (rejected) {
        this.append({ type: "task.retried", taskId: rejected.definition.id });
        return this.result("progress");
      }
      return this.result("blocked", "No dispatchable tasks; inspect held, failed or cancelled dependencies");
    }
    let documentContext: FactoryDocumentText[];
    try {
      documentContext = await this.loadDocumentContext();
    } catch (error) {
      if (error instanceof Blocked) return this.result("blocked", error.message);
      throw error;
    }
    const dispatch = this.selectWorker(run, task);
    if (!dispatch) return this.result("blocked", task.assignedWorkerId ? "Assigned worker model is unavailable" : "No available worker model");
    const { worker, lease, settings: workerSettings } = dispatch;
    const attempt: Attempt = { taskId: task.definition.id, attemptId: randomUUID() };
    const workerId = worker.id;
    let leaseHandedOff = false;
    try {
      this.append({ type: "task.started", ...attempt, workerId });
      const worktree = await this.workspace.createAttempt(attempt.taskId, attempt.attemptId, task.definition.allowedPaths);
      leaseHandedOff = true;
      const worker = await this.turn("worker", workerId, worktree.path,
        workerPrompt(run.snapshot.definition, task.definition, worktree.baseRevision, task.retryFeedback, documentContext), attempt, lease, task.definition.allowedPaths, workerSettings);
      this.requireCompleted(worker);
      const candidate = await this.workspace.seal(worktree.id);
      this.append({ type: "task.submitted", ...attempt, revision: candidate.revision });
      const gate = await this.gate.run(this.workspace, task.definition, candidate.revision);
      const gated = this.append({ type: "task.gated", ...attempt, evidence: gate.evidence });
      if (this.task(gated, attempt).status !== "review") return this.result("blocked", "Candidate checks require attention");
      const verdict = await this.review(task.definition, gate.evidence, candidate.changes.map(change => change.path), attempt);
      const judged = this.append({ type: "task.judged", ...attempt, evidence: verdict });
      const verified = this.task(judged, attempt);
      if (verified.status === "rejected") return this.result("progress");
      if (verified.status !== "verified") return this.result("blocked", "Judge requires attention");
      const prepared = await this.workspace.prepareIntegration(candidate.id, verified);
      if (prepared.kind === "conflict") throw new Blocked("Integration conflict");
      const integration = prepared.integration;
      const integrationGate = await this.gate.run(this.workspace, task.definition, integration.revision);
      if (integrationGate.evidence.results.some(result => result.status !== "passed")) throw new Blocked("Integration checks did not pass");
      const integrationJudge = await this.review(task.definition, integrationGate.evidence, candidate.changes.map(change => change.path), attempt);
      if (integrationJudge.verdict !== "accept") throw new Blocked("Integrated revision was not accepted: " + integrationJudge.findings.join("; ").slice(0, 1000));
      this.store.prepareIntegration(this.runId, this.state().snapshot.sequence, {
        previousRevision: integration.previousRevision,
        event: { type: "task.integrated", ...attempt, revision: integration.revision, gate: integrationGate.evidence, judge: integrationJudge }
      });
      try {
        await this.workspace.promoteIntegration(integration.id, verified, integrationGate.evidence, integrationJudge);
      } catch {
        return this.result("blocked", "Git promotion not confirmed; integration intent retained");
      }
      this.store.reconcileIntegration(this.runId, await this.workspace.resultRevision());
      return this.result("progress");
    } catch (error) {
      if (this.store.pendingIntegration(this.runId)) return this.result("blocked", "Pending integration requires reconciliation");
      const current = this.state();
      const active = current.snapshot.tasks.find(t => t.definition.id === attempt.taskId && t.attemptId === attempt.attemptId);
      const reason = error instanceof Blocked ? error.message : "Task execution failed; inspect host diagnostics";
      if (active && ["running", "submitted", "review", "verified"].includes(active.status) && ["running", "paused"].includes(current.snapshot.phase)) {
        this.append({ type: "task.held", ...attempt, reason });
      }
      return this.result("blocked", reason);
    } finally {
      if (!leaseHandedOff) this.models.release(lease.id);
    }
  }

  private async loadDocumentContext(): Promise<FactoryDocumentText[]> {
    const documents = this.state().snapshot.definition.documents;
    if (documents.length === 0) return [];
    if (!this.documents) throw new Blocked("Factory documents are not connected to the agent host");
    try {
      return await this.documents.context(documents);
    } catch {
      throw new Blocked("Factory documents are missing, invalid or exceed the context limit");
    }
  }

  private async review(task: FactoryTaskDefinition, evidence: FactoryGateEvidence, paths: string[], attempt: Attempt): Promise<FactoryJudgeEvidence> {
    const judgeId = "judge-" + randomUUID();
    const outcome = await this.inspectTurn("judge", evidence.revision, judgePrompt(this.state().snapshot.definition, task, evidence, paths, await this.loadDocumentContext()), attempt, judgeId);
    this.requireCompleted(outcome);
    try {
      return parseJudgeVerdict(outcome.result.text, evidence.revision, judgeId);
    } catch {
      throw new Blocked("Judge returned an invalid verdict");
    }
  }

  private async inspectTurn(role: "director" | "judge", revision: string, prompt: string, attempt?: Attempt, agentId = role + "-" + randomUUID()): Promise<TurnOutcome> {
    const inspection = await this.workspace.createInspection(revision);
    await this.workspace.assertInspectionClean(inspection.id);
    const lease = this.acquire(role);
    if (!lease) {
      await this.workspace.removeInspection(inspection.id);
      throw new Blocked("No available " + role + " model");
    }
    const outcome = await this.turn(role, agentId, inspection.path, prompt, attempt, lease);
    if (outcome.result.terminated) {
      try {
        await this.workspace.assertInspectionClean(inspection.id);
        await this.workspace.removeInspection(inspection.id);
      } catch {
        throw new Blocked("Read-only inspection changed or could not be removed");
      }
    }
    return outcome;
  }

  private requireCompleted(outcome: TurnOutcome): void {
    if (!outcome.result.terminated) throw new Blocked("Agent termination not confirmed");
    if (!outcome.accounted) throw new Blocked("Agent usage requires reconciliation");
    if (outcome.result.status !== "completed") throw new Blocked(outcome.result.reason ?? "Agent did not complete");
  }

  private selectWorker(run: FactoryStoredRun, task: FactoryTaskState): { worker: FactoryWorkerProfile; lease: FactoryModelLease; settings: FactoryRoleSettings } | null {
    const workers = factoryWorkers(run.snapshot);
    const eligible = task.assignedWorkerId ? workers.filter(worker => worker.id === task.assignedWorkerId) : workers.filter(worker => worker.assignment === "automatic");
    const start = task.assignedWorkerId || eligible.length === 0 ? 0 : run.snapshot.tasks.reduce((sum, item) => sum + item.attempts, 0) % eligible.length;
    for (let offset = 0; offset < eligible.length; offset++) {
      const worker = eligible[(start + offset) % eligible.length]!;
      const { modelId: inheritedModel, additionalInstructions, ...limits } = this.settings.roles.worker;
      const modelId = worker.id === DEFAULT_FACTORY_WORKER_ID ? inheritedModel : worker.modelId;
      const instructions = worker.additionalInstructions ?? additionalInstructions;
      const settings: FactoryRoleSettings = { ...limits, ...(modelId ? { modelId } : {}), ...(instructions ? { additionalInstructions: instructions } : {}) };
      const lease = this.acquire("worker", settings);
      if (lease) return { worker, lease, settings };
    }
    return null;
  }

  private acquire(role: Role, settings = this.settings.roles[role]): FactoryModelLease | null {
    const modelId = settings.modelId;
    return this.models.acquire({ role, requiredCapabilities: ["tools"], ...(modelId ? { preferredModelId: modelId } : {}) });
  }

  private async turn(role: Role, agentId: string, path: string, prompt: string, attempt: Attempt | undefined, lease: FactoryModelLease, allowedPaths?: string[], config = this.settings.roles[role]): Promise<TurnOutcome> {
    const reservationId = randomUUID();
    try {
      this.store.reserve(this.runId, { id: reservationId, tokens: config.reservationTokens, ...(attempt ? { attempt } : {}) });
    } catch {
      this.models.release(lease.id);
      throw new Blocked("Unable to reserve token budget");
    }
    let result: FactoryTurnResult;
    try {
      result = await this.turns.run({
        agentId, role, model: lease.model, workspacePath: path, prompt, timeoutMs: config.timeoutMs,
        ...(allowedPaths ? { allowedPaths } : {}),
        ...(config.additionalInstructions ? { additionalInstructions: config.additionalInstructions } : {})
      });
    } catch {
      result = { status: "failed", text: "", totalTokens: null, terminated: false, reason: "Agent host failed" };
    }
    if (result.terminated) this.models.release(lease.id);
    const accounted = result.terminated && result.totalTokens !== null;
    if (accounted) this.store.settle(this.runId, reservationId, result.totalTokens!);
    else this.store.markUncertain(this.runId, reservationId);
    return { result, accounted };
  }

  private task(run: FactoryStoredRun, attempt: Attempt): FactoryTaskState {
    const task = run.snapshot.tasks.find(t => t.definition.id === attempt.taskId && t.attemptId === attempt.attemptId);
    ensure(task, "Task attempt disappeared");
    return task;
  }

  private state(): FactoryStoredRun {
    return this.store.get(this.runId);
  }

  private append(event: FactoryEvent): FactoryStoredRun {
    return this.store.append(this.runId, this.state().snapshot.sequence, event);
  }

  private result(kind: FactoryCoordinatorResult["kind"], reason?: string): FactoryCoordinatorResult {
    return { kind, ...(reason ? { reason } : {}), snapshot: this.state() };
  }

  private async assertHead(): Promise<string> {
    const revision = await this.workspace.resultRevision();
    ensure(!this.store.pendingIntegration(this.runId) && revision === this.store.expectedResultRevision(this.runId), "Git head requires reconciliation");
    return revision;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}
