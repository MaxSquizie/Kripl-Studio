import type { FactoryCreateRequest, FactoryDocument, FactoryRunView, FactoryDesktopCommand, FactoryDesktopCommandResult, FactoryAgentHost, FactoryModelProfile, FactoryWorkerInput, FactoryExecutionState, AgentInteractionRequest, FactoryCheckInput, FactoryConfiguredCheck, FactoryBudgetSettings } from "@kripl/core";
import { FactoryDocumentStore, FactoryGitWorkspace, FactoryRunCatalog, FactorySqliteStore, parseFactoryCreateRequest, FactoryCoordinator, FactoryGateRunner, FactoryModelPool, FactoryAgentTurnExecutor } from "@kripl/factory-runtime";
import { randomUUID } from "node:crypto";
import { mkdir, open, unlink, lstat, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import { AgentOperationQueue } from "./agent-operation-queue.js";

export interface FactoryDesktopServiceOptions {
  storageRoot: string;
  isKnownProject(path: string): boolean;
  pickDocuments(): Promise<string[]>;
  pickResultBundle?(name: string): Promise<string | null>;
  approveRecovery?(name: string, previousPid: number | null): Promise<boolean>;
  pickCheckExecutable?(): Promise<string | null>;
  approveDelete?(name: string): Promise<boolean>;
  approveCheck?(check: FactoryCheckInput, repositoryPath: string): Promise<boolean>;
  execution?: {
    probeModel(model: FactoryModelProfile): Promise<boolean>;
    checkExecutionAllowed?(): boolean;
    createHost(runId: string, autoConfirmRequests: boolean): FactoryAgentHost;
    withInference<T>(operation: () => Promise<T>, keepAwake?: boolean): Promise<T>;
    onUnconfirmedTermination(): void;
  };
}

const MAX_PENDING_DOCUMENTS = 128;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function identifier(value: unknown): string {
  ensure(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value), "Invalid factory identity");
  return value;
}

function purpose(value: unknown): FactoryDocument["purpose"] {
  ensure(value === "requirement" || value === "reference" || value === "artifact", "Invalid document purpose");
  return value;
}

function parseWorker(value: unknown): FactoryWorkerInput {
  ensure(value && typeof value === "object" && !Array.isArray(value), "Invalid worker profile");
  const input = value as Record<string, unknown>;
  ensure(typeof input.name === "string" && input.name.trim().length > 0 && input.name.trim().length <= 80, "Invalid worker name");
  ensure(input.assignment === "automatic" || input.assignment === "manual", "Invalid worker assignment");
  ensure(input.additionalInstructions === undefined || typeof input.additionalInstructions === "string" && input.additionalInstructions.length <= 32768, "Invalid worker instructions");
  return { name: input.name.trim(), assignment: input.assignment,
    ...(input.modelId === undefined ? {} : { modelId: identifier(input.modelId) }),
    ...(typeof input.additionalInstructions === "string" && input.additionalInstructions.trim() ? { additionalInstructions: input.additionalInstructions } : {}) };
}

function parseCheck(value: unknown): FactoryCheckInput {
  ensure(value && typeof value === "object" && !Array.isArray(value), "Invalid check");
  const input = value as Record<string, unknown>;
  ensure(typeof input.description === "string" && input.description.trim().length > 0 && input.description.length <= 512, "Invalid check description");
  ensure(typeof input.executable === "string" && input.executable.length <= 32768 && !input.executable.includes("\0") && isAbsolute(input.executable), "Select an absolute executable");
  ensure(Array.isArray(input.args) && input.args.length <= 64 && input.args.every(arg => typeof arg === "string" && arg.length <= 4096 && !arg.includes("\0")), "Invalid check arguments");
  ensure(typeof input.timeoutMs === "number" && Number.isSafeInteger(input.timeoutMs) && input.timeoutMs > 0 && input.timeoutMs <= 30 * 60 * 1000, "Invalid check timeout");
  ensure((input.criticOnly === undefined || typeof input.criticOnly === "boolean") && (input.acceptsCriticInput === undefined || typeof input.acceptsCriticInput === "boolean") && (!input.acceptsCriticInput || input.criticOnly === true), "Invalid Critic check authorization");
  ensure(input.requiredAtCompletion === undefined || typeof input.requiredAtCompletion === "boolean" && (!input.requiredAtCompletion || !input.acceptsCriticInput), "Mandatory checks must be fixed commands");
  return { description: input.description.trim(), executable: input.executable, args: [...input.args] as string[], timeoutMs: input.timeoutMs, ...(input.requiredAtCompletion === true ? { requiredAtCompletion: true } : {}), ...(input.criticOnly === true ? { criticOnly: true } : {}), ...(input.acceptsCriticInput === true ? { acceptsCriticInput: true } : {}) };
}

function parseCommand(value: unknown): FactoryDesktopCommand {
  ensure(value && typeof value === "object" && !Array.isArray(value), "Invalid factory command");
  const item = value as Record<string, unknown>;
  ensure(typeof item.expectedSequence === "number" && Number.isSafeInteger(item.expectedSequence) && item.expectedSequence >= 0, "Invalid factory sequence");
  const expectedSequence = item.expectedSequence;
  switch (item.kind) {
    case "plan": case "approve": case "step": case "run": case "pause": case "resume": case "stop": case "apply-revision": case "discard-revision": case "reset-planning": case "delete": case "enable-critic": case "export-result": case "recover": case "report":
      return { kind: item.kind, expectedSequence };
    case "replan":
      ensure(typeof item.text === "string" && item.text.trim().length > 0 && item.text.length <= 32768, "Invalid Director request");
      return { kind: item.kind, expectedSequence, text: item.text };
    case "owner-revision":
    case "owner-plan":
      ensure(typeof item.text === "string" && item.text.length <= 512 * 1024, "Invalid owner plan");
      return { kind: item.kind, expectedSequence, text: item.text };
    case "approve-candidate":
      ensure(typeof item.revision === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.revision), "Invalid candidate revision");
      return { kind: item.kind, expectedSequence, taskId: identifier(item.taskId), attemptId: identifier(item.attemptId), revision: item.revision };
    case "update-budget": {
      ensure(item.budget && typeof item.budget === "object" && !Array.isArray(item.budget), "Invalid budget settings");
      const budget = item.budget as Record<string, unknown>;
      ensure(budget.limits && typeof budget.limits === "object" && !Array.isArray(budget.limits), "Invalid token limits");
      const limits = budget.limits as Record<string, unknown>;
      const valid = (value: unknown) => value === null || typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000_000;
      ensure(valid(limits.totalTokens) && (limits.perTaskTokens === undefined || limits.perTaskTokens !== null && valid(limits.perTaskTokens)) && valid(budget.criticTokenBudget), "Invalid token limits");
      const parsed = { limits: { totalTokens: limits.totalTokens, ...(limits.perTaskTokens === undefined ? {} : { perTaskTokens: limits.perTaskTokens }) }, criticTokenBudget: budget.criticTokenBudget } as FactoryBudgetSettings;
      return { kind: item.kind, expectedSequence, budget: parsed };
    }
    case "retry":
      return { kind: item.kind, expectedSequence, taskId: identifier(item.taskId) };
    case "approve-check":
      return { kind: item.kind, expectedSequence, check: parseCheck(item.check) };
    case "remove-check":
      return { kind: item.kind, expectedSequence, checkId: identifier(item.checkId) };
    case "autonomous-acceptance":
    case "auto-confirm":
      ensure(typeof item.enabled === "boolean", "Invalid confirmation policy");
      return { kind: item.kind, expectedSequence, enabled: item.enabled };
    case "save-worker":
      return { kind: item.kind, expectedSequence, worker: parseWorker(item.worker), ...(item.workerId === undefined ? {} : { workerId: identifier(item.workerId) }) };
    case "assign-worker":
      return { kind: item.kind, expectedSequence, taskId: identifier(item.taskId), workerId: item.workerId === null ? null : identifier(item.workerId) };
    default:
      throw new Error("Unknown factory command");
  }
}

export class FactoryDesktopService {
  private readonly documents: FactoryDocumentStore;
  private readonly catalog: FactoryRunCatalog;
  private readonly issued = new Map<string, FactoryDocument>();
  private readonly operations = new AgentOperationQueue();
  private readonly executions = new Map<string, FactoryExecutionState>();
  private readonly pickedExecutables = new Set<string>();
  private readonly confirmations = new Map<string, { executionId: string; requestId: string; resolve(value: boolean | null): void }>();

  private constructor(private readonly options: FactoryDesktopServiceOptions, private readonly store: FactorySqliteStore) {
    this.documents = new FactoryDocumentStore(join(options.storageRoot, "documents"));
    this.catalog = new FactoryRunCatalog(store, join(options.storageRoot, "workspaces"), this.documents);
  }

  static async open(options: FactoryDesktopServiceOptions): Promise<FactoryDesktopService> {
    await mkdir(options.storageRoot, { recursive: true, mode: 0o700 });
    return new FactoryDesktopService(options, new FactorySqliteStore(join(options.storageRoot, "factory.sqlite")));
  }

  close(): void {
    this.store.close();
  }

  list() {
    return this.catalog.list();
  }

  get(id: unknown): FactoryRunView {
    const runId = identifier(id);
    const view = this.catalog.get(runId);
    const execution = this.executions.get(runId);
    return execution ? { ...view, execution: structuredClone(execution) } : view;
  }

  baseRevision(repositoryPath: unknown): Promise<string> {
    ensure(typeof repositoryPath === "string" && this.options.isKnownProject(repositoryPath), "Select a known project");
    return FactoryGitWorkspace.resolveBase(repositoryPath);
  }

  create(value: unknown): Promise<FactoryRunView> {
    return this.operations.run(async () => {
      const request: FactoryCreateRequest = parseFactoryCreateRequest(value);
      ensure(this.options.isKnownProject(request.repositoryPath), "Select a known project");
      ensure(request.coordinator.approvedCheckIds.length === 0, "Factory check approval is not connected yet");
      const documents = request.documents.map(document => {
        const issued = this.issued.get(document.id);
        ensure(issued && issued.digest === document.digest && issued.name === document.name && issued.purpose === document.purpose, "Select this document through the native file picker");
        return issued;
      });
      const result = await this.catalog.create({ ...request, documents });
      for (const document of documents) this.issued.delete(document.id);
      return result;
    });
  }

  pick(value: unknown): Promise<FactoryDocument[]> {
    return this.operations.run(async () => {
      const kind = purpose(value);
      const paths = await this.options.pickDocuments();
      ensure(paths.length <= 32, "Select at most 32 documents");
      ensure(paths.length + this.issued.size <= MAX_PENDING_DOCUMENTS, "Too many pending documents; restart the app to clear unassigned selections");
      const result: FactoryDocument[] = [];
      for (const path of paths) result.push(await this.documents.importText(path, kind));
      for (const document of result) this.issued.set(document.id, document);
      return structuredClone(result);
    });
  }

  pickCheckExecutable(): Promise<string | null> {
    return this.operations.run(async () => {
      ensure(this.options.pickCheckExecutable, "Executable picker unavailable");
      const path = await this.options.pickCheckExecutable();
      if (path) {
        ensure(isAbsolute(path), "Invalid executable path");
        if (this.pickedExecutables.size >= 64) this.pickedExecutables.clear();
        this.pickedExecutables.add(path);
      }
      return path;
    });
  }

  read(runId: unknown, documentId: unknown) {
    return this.catalog.readDocument(identifier(runId), identifier(documentId));
  }

  listChanges(runId: unknown) {
    return this.catalog.listChanges(identifier(runId));
  }

  fileDiff(runId: unknown, attemptId: unknown, path: unknown) {
    ensure(typeof path === "string" && path.length <= 32768, "Invalid file path");
    return this.catalog.fileDiff(identifier(runId), identifier(attemptId), path);
  }

  respondInteraction(runId: unknown, executionId: unknown, requestId: unknown, value: unknown): FactoryRunView {
    const id = identifier(runId);
    const pending = this.confirmations.get(id);
    ensure(pending && pending.executionId === identifier(executionId) && typeof requestId === "string" && pending.requestId === requestId, "No matching owner confirmation");
    ensure(typeof value === "boolean", "Invalid confirmation response");
    pending.resolve(value);
    return this.get(id);
  }

  private waitForConfirmation(id: string, request: AgentInteractionRequest, signal: AbortSignal): Promise<boolean | null> {
    const live = this.executions.get(id);
    if (!live || live.control || signal.aborted || this.confirmations.has(id) || request.kind !== "confirm") return Promise.resolve(null);
    live.interaction = structuredClone(request);
    return new Promise(resolve => {
      const finish = (value: boolean | null) => {
        if (this.confirmations.get(id)?.resolve !== finish) return;
        this.confirmations.delete(id);
        delete live.interaction;
        signal.removeEventListener("abort", abort);
        resolve(value);
      };
      const abort = () => finish(null);
      this.confirmations.set(id, { executionId: live.id, requestId: request.id, resolve: finish });
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  requestControl(runId: unknown, executionId: unknown, value: unknown): FactoryRunView {
    const id = identifier(runId);
    const execution = this.executions.get(id);
    ensure(execution && execution.id === identifier(executionId) && execution.kind === "run", "No matching continuous execution");
    ensure(value === "pause" || value === "stop", "Invalid execution control");
    if (execution.control !== "stop") execution.control = value;
    this.confirmations.get(id)?.resolve(false);
    return this.get(id);
  }

  private async recover(id: string, expectedSequence: number): Promise<FactoryDesktopCommandResult> {
    const current = this.catalog.get(id);
    ensure(current.run.snapshot.sequence === expectedSequence, "Stale factory sequence");
    ensure(!this.executions.size && this.options.approveRecovery, "Recovery is not available during execution");
    const lockPath = join(this.options.storageRoot, "execution.lock");
    const recoveryPath = join(this.options.storageRoot, "recovery.lock");
    const recoveryLock = await open(recoveryPath, "wx", 0o600).catch(() => { throw new Error("Another recovery is active or recovery.lock requires manual inspection"); });
    let lock: Awaited<ReturnType<typeof open>> | undefined;
    let stale: { pid: number; contents: string } | undefined;
    try {
      const readLock = async (): Promise<{ pid: number; contents: string } | undefined> => {
        let handle: Awaited<ReturnType<typeof open>>;
        try {
          const info = await lstat(lockPath);
          ensure(info.isFile() && !info.isSymbolicLink() && info.size <= 4096, "Invalid execution lock");
          handle = await open(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
        try {
          const info = await handle.stat();
          ensure(info.isFile() && info.size <= 4096, "Invalid execution lock");
          const contents = await handle.readFile("utf8");
          const value = JSON.parse(contents) as { runId?: unknown; pid?: unknown };
          ensure(value.runId === id && typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0 && value.pid <= 2147483647, "Execution lock belongs to another fabric or is invalid");
          let dead = false;
          try { process.kill(value.pid, 0); }
          catch (error) { dead = (error as NodeJS.ErrnoException).code === "ESRCH"; }
          ensure(dead, "Previous host is still running or its termination cannot be verified; close it first");
          return { pid: value.pid, contents };
        } finally { await handle.close(); }
      };
      stale = await readLock();
      if (!stale) {
        lock = await open(lockPath, "wx", 0o600);
        await lock.writeFile(JSON.stringify({ runId: id, pid: process.pid }));
        await lock.sync();
      }
      if (!await this.options.approveRecovery(current.run.snapshot.definition.name, stale?.pid ?? null)) return { view: current, reason: "Recovery cancelled" };
      if (stale) {
        const observed = await readLock();
        ensure(observed?.contents === stale.contents, "Execution lock changed during recovery");
        await unlink(lockPath);
        lock = await open(lockPath, "wx", 0o600);
        await lock.writeFile(JSON.stringify({ runId: id, pid: process.pid }));
        await lock.sync();
      }
      const view = await this.catalog.recover(id, expectedSequence);
      return { view, reason: "Recovered committed results and retained candidates. Interrupted usage is estimated; resume the fabric to continue." };
    } finally {
      try {
        if (lock) { await lock.close(); await unlink(lockPath); }
      } finally {
        await recoveryLock.close();
        await unlink(recoveryPath);
      }
    }
  }

  command(runId: unknown, value: unknown): Promise<FactoryDesktopCommandResult> {
    const id = identifier(runId);
    const command = parseCommand(value);
    if (command.kind === "report") return Promise.resolve({ view: this.get(id), report: this.store.report(id) });
    return this.operations.run(async () => {
      if (command.kind === "recover") return this.recover(id, command.expectedSequence);
      const current = this.catalog.get(id);
      ensure(command.kind === "delete" || command.kind === "export-result" || !current.recoveryRequired, "Factory requires explicit host recovery");
      ensure(current.run.snapshot.sequence === command.expectedSequence, "Stale factory sequence");
      const configuration = this.store.configuration(id);
      ensure(configuration, "Factory configuration missing");
      const execution = this.options.execution;
      ensure(execution, "Factory execution host is unavailable");
      const lockPath = join(this.options.storageRoot, "execution.lock");
      const lock = await open(lockPath, "wx", 0o600).catch(() => { throw new Error("Factory execution is locked; another host or interrupted process requires reconciliation"); });
      let unsafe = false;
      try {
        await lock.writeFile(JSON.stringify({ runId: id, pid: process.pid }));
        await lock.sync();
        ensure(this.store.get(id).snapshot.sequence === command.expectedSequence, "Stale factory sequence");
        if (command.kind === "export-result") {
          ensure(this.options.pickResultBundle, "Result export is unavailable");
          ensure(!current.run.snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Finish or recover the active attempt before export");
          const destination = await this.options.pickResultBundle(current.run.snapshot.definition.name);
          if (!destination) return { view: current, reason: "Export cancelled" };
          const revision = await this.catalog.exportResult(id, command.expectedSequence, destination);
          return { view: this.catalog.get(id), reason: "Exported Git bundle " + revision.slice(0, 12) + " to " + destination };
        }
        if (command.kind === "delete") {
          ensure(this.options.approveDelete, "Factory deletion confirmation unavailable");
          ensure(!this.executions.has(id), "Factory execution is active");
          if (!await this.options.approveDelete(current.run.snapshot.definition.name)) return { view: current, reason: "Deletion cancelled" };
          const reason = await this.catalog.delete(id, command.expectedSequence);
          return { view: current, deleted: true, ...(reason ? { reason } : {}) };
        }
        const workspace = await this.catalog.openWorkspace(id);
        const snapshot = current.run.snapshot;
        const fullAuto = snapshot.autoConfirmRequests === true && snapshot.autonomousAcceptance === true;
        if (fullAuto && current.run.budget.uncertain > 0 && ["run", "step", "retry", "resume", "plan", "replan"].includes(command.kind)) {
          this.store.settleIdleUncertainEstimates(id);
        }
        if (command.kind === "update-budget") {
          this.store.updateBudget(id, command.expectedSequence, command.budget);
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "enable-critic") {
          this.store.enableCritic(id, command.expectedSequence);
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "approve-candidate") {
          const task = snapshot.tasks.find(item => item.definition.id === command.taskId && item.attemptId === command.attemptId && item.candidateRevision === command.revision);
          ensure(task && task.status === "held", "Stale or unavailable candidate");
          const record = this.store.submittedCandidates(id).find(item => item.taskId === command.taskId && item.attemptId === command.attemptId && item.revision === command.revision);
          ensure(record, "Candidate record missing");
          const candidate = await workspace.restoreCandidate(record);
          ensure(candidate.baseRevision === await workspace.resultRevision(), "Candidate base changed; cannot approve stale changes");
          this.store.append(id, command.expectedSequence, { type: "task.manual-approved", taskId: command.taskId, attemptId: command.attemptId, revision: command.revision, criterionIds: task.definition.criteria.filter(c => c.proof.kind === "manual").map(c => c.id) });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "reset-planning") {
          this.store.append(id, command.expectedSequence, { type: "plan.reset" });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "apply-revision" || command.kind === "discard-revision") {
          this.store.append(id, command.expectedSequence, { type: command.kind === "apply-revision" ? "plan.revision-accepted" : "plan.revision-discarded" });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "approve-check") {
          ensure((snapshot.phase === "draft" && snapshot.tasks.length === 0) || (snapshot.criticEnabled && command.check.criticOnly === true && ["draft", "running", "paused"].includes(snapshot.phase) && !snapshot.pendingPlanRevision && !snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status))), "Checks are immutable after planning");
          ensure(this.pickedExecutables.has(command.check.executable) && this.options.approveCheck, "Select an executable through the native picker");
          ensure(execution.checkExecutionAllowed?.() === true, "Command checks disabled by owner policy");
          const check: FactoryConfiguredCheck = { ...command.check, id: "check-" + randomUUID() };
          new FactoryGateRunner([check]);
          if (!await this.options.approveCheck(command.check, snapshot.definition.repositoryPath)) return { view: this.catalog.get(id), reason: "Check approval cancelled" };
          this.store.append(id, command.expectedSequence, { type: "check.approved", check });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "remove-check") {
          this.store.append(id, command.expectedSequence, { type: "check.removed", checkId: command.checkId });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "autonomous-acceptance") {
          this.store.append(id, command.expectedSequence, { type: "run.autonomous-acceptance", enabled: command.enabled });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "auto-confirm") {
          this.store.append(id, command.expectedSequence, { type: "run.auto-confirm", enabled: command.enabled });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "save-worker") {
          ensure(command.workerId === undefined || snapshot.workers?.some(worker => worker.id === command.workerId), "Unknown editable worker");
          this.store.append(id, command.expectedSequence, { type: "worker.saved", worker: { ...command.worker, id: command.workerId ?? randomUUID() } });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "assign-worker") {
          this.store.append(id, command.expectedSequence, { type: "task.assigned", taskId: command.taskId, workerId: command.workerId });
          return { view: this.catalog.get(id) };
        }
        if (command.kind === "pause" || command.kind === "resume" || command.kind === "stop") {
          ensure(!snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Task is still active; reconcile before changing phase");
          const type = command.kind === "pause" ? "run.paused" : command.kind === "resume" ? "run.resumed" : "run.stopped";
          if (command.kind === "resume" && fullAuto && snapshot.pendingPlanRevision && snapshot.definition.autonomy !== "strict-plan") {
            const revised = this.store.append(id, command.expectedSequence, { type: "plan.revision-accepted" });
            this.store.append(id, revised.snapshot.sequence, { type });
          } else this.store.append(id, command.expectedSequence, { type });
          return { view: this.catalog.get(id) };
        }
        const models = new FactoryModelPool(configuration.models, configuration.resourceGroups);
        const turns = new FactoryAgentTurnExecutor(execution.createHost(id, snapshot.autoConfirmRequests === true), (activity, agentId) => {
          const live = this.executions.get(id);
          if (live) {
            live.activities = (live.activities ?? []).filter(item => item.agentId !== agentId);
            if (activity) live.activities.push(activity);
            const first = live.activities[0];
            if (first) live.activity = first;
            else delete live.activity;
          }
        }, (request, signal) => this.waitForConfirmation(id, request, signal), snapshot.autoConfirmRequests === true);
        const checks = snapshot.checks ?? [];
        const allowed = execution.checkExecutionAllowed?.() === true;
        const coordinatorSettings = { ...configuration.coordinator, stagedPlanning: configuration.coordinator.stagedPlanning ?? true, approvedCheckIds: checks.filter(check => !check.criticOnly).map(check => check.id), maxParallelWorkers: snapshot.autoConfirmRequests === true ? configuration.coordinator.maxParallelWorkers ?? 1 : 1 };
        const coordinator = new FactoryCoordinator(id, this.store, workspace, new FactoryGateRunner(allowed ? checks : [], () => execution.checkExecutionAllowed?.() === true), models, turns, coordinatorSettings, this.documents);
        if (command.kind === "owner-revision") {
          await coordinator.proposeOwnerRevision(command.text);
        } else if (command.kind === "owner-plan") {
          await coordinator.submitOwnerPlan(command.text);
        } else if (command.kind === "approve") {
          await coordinator.start(true);
        } else if (command.kind === "retry") {
          await coordinator.retry(command.taskId);
        } else if (command.kind === "plan" || command.kind === "step" || command.kind === "run" || command.kind === "replan") {
          const kind = command.kind;
          if (checks.some(check => !check.criticOnly || check.requiredAtCompletion) && !allowed) return { view: this.catalog.get(id), reason: "Command checks disabled by owner policy" };
          for (const check of checks.filter(item => item.requiredAtCompletion)) {
            if (!(await stat(check.executable).catch(() => undefined))?.isFile()) return { view: this.catalog.get(id), reason: "Preflight: mandatory check executable unavailable — " + check.description };
          }
          const outcome: FactoryDesktopCommandResult = await execution.withInference(async () => {
            const live: FactoryExecutionState = { id: randomUUID(), kind, startedAt: Date.now() };
            this.executions.set(id, live);
            try {
              for (const model of configuration.models) {
                if (live.control) break;
                models.setAvailable(model.id, await execution.probeModel(model).catch(() => false));
              }
              if (kind === "run" && snapshot.phase === "draft" && snapshot.definition.autonomy === "autonomous" && !live.control) {
                if (!snapshot.tasks.length) {
                  const planned = await coordinator.proposePlan();
                  if (planned.kind !== "progress") return { view: this.catalog.get(id), reason: planned.reason ?? "Automatic planning did not complete" };
                }
                if (this.store.get(id).snapshot.phase === "draft" && !live.control) await coordinator.start();
              }
              let result = command.kind === "replan" ? await coordinator.proposeRevision(command.text) : kind === "plan" ? await coordinator.proposePlan() : kind === "step" ? await coordinator.step() : await coordinator.runUntilBlocked(100, () => Boolean(live.control));
              while (kind === "run" && fullAuto && !live.control && result.kind === "blocked" && result.reason === "Execution step limit reached") {
                const sequence = result.snapshot.snapshot.sequence;
                result = await coordinator.runUntilBlocked(100, () => Boolean(live.control));
                if (result.snapshot.snapshot.sequence === sequence) break;
              }
              if (live.control && !turns.hasUnconfirmedTermination && !this.store.pendingIntegration(id)) {
                const state = this.store.get(id);
                if ((state.snapshot.phase === "running" || (state.snapshot.phase === "draft" && live.control === "stop")) && !state.snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status))) {
                  this.store.append(id, state.snapshot.sequence, { type: live.control === "pause" ? "run.paused" : "run.stopped" });
                  return { view: this.catalog.get(id), reason: live.control === "pause" ? "Paused at task boundary" : "Stopped at task boundary" };
                }
              }
              return { view: this.catalog.get(id), ...(result.reason ? { reason: result.reason } : {}) };
            } finally {
              this.confirmations.get(id)?.resolve(null);
              this.executions.delete(id);
              if (turns.hasUnconfirmedTermination) {
                unsafe = true;
                execution.onUnconfirmedTermination();
              }
            }
          }, snapshot.autoConfirmRequests === true);
          this.store.recordOutcome(id, outcome.view.run.snapshot.sequence, outcome.reason ?? outcome.view.run.snapshot.phase);
          return { ...outcome, ...(kind === "run" ? { report: this.store.report(id) } : {}) };
        }
        return { view: this.catalog.get(id) };
      } finally {
        await lock.close();
        if (!unsafe) await unlink(lockPath);
      }
    });
  }

}
