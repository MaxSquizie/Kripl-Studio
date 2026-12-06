import type { FactoryDefinition, FactoryEvent, FactoryEventRecord, FactoryGateEvidence, FactoryJudgeEvidence, FactorySnapshot, FactoryTaskDefinition, FactoryTaskState, FactoryWorkerProfile } from "@kripl/core";
import { factoryTaskAttemptLimit } from "@kripl/core";

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const nonempty = (v: string) => typeof v === "string" && v.trim().length > 0;
const revision = (v: string) => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
const unique = (values: string[]) => values.every(nonempty) && new Set(values).size === values.length;

export const DEFAULT_FACTORY_WORKER_ID = "worker-default";

export function factoryWorkers(snapshot: FactorySnapshot): FactoryWorkerProfile[] {
  return [{ id: DEFAULT_FACTORY_WORKER_ID, name: "Worker", assignment: "automatic" }, ...structuredClone(snapshot.workers ?? [])];
}

function validateWorker(worker: FactoryWorkerProfile): void {
  ensure(worker && typeof worker.id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(worker.id) &&
    worker.id !== DEFAULT_FACTORY_WORKER_ID && nonempty(worker.name) && worker.name.length <= 80 &&
    worker.name === worker.name.trim() && !/[\x00-\x1f\x7f]/.test(worker.name) &&
    (worker.assignment === "automatic" || worker.assignment === "manual") &&
    (worker.modelId === undefined || /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(worker.modelId)) &&
    (worker.additionalInstructions === undefined || typeof worker.additionalInstructions === "string" && worker.additionalInstructions.length <= 32768),
    "Invalid worker profile");
}

function validateGraph(tasks: FactoryTaskDefinition[]): void {
  const ids = new Set(tasks.map(task => task.id));
  ensure(ids.size === tasks.length, "Duplicate task ID");
  const pending = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    ensure([task.id, task.title, task.instruction].every(nonempty), "Invalid task");
    ensure(Number.isSafeInteger(task.maxAttempts) && task.maxAttempts > 0, "Invalid attempt limit");
    ensure(unique(task.dependencies) && unique(task.allowedPaths), "Duplicate or empty dependency or path");
    ensure(task.criteria.length > 0 && unique(task.criteria.map(c => c.id)), "Missing or duplicate acceptance criteria");
    for (const criterion of task.criteria) {
      ensure(nonempty(criterion.description) && (criterion.proof.kind === "manual" || (criterion.proof.kind === "check" && nonempty(criterion.proof.checkId))), "Invalid acceptance proof");
    }
    pending.set(task.id, task.dependencies.length);
    for (const dependency of task.dependencies) {
      ensure(ids.has(dependency), "Unknown dependency");
      const next = dependents.get(dependency) ?? [];
      next.push(task.id);
      dependents.set(dependency, next);
    }
  }
  const queue = tasks.filter(task => task.dependencies.length === 0).map(task => task.id);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    for (const id of dependents.get(queue[cursor]!) ?? []) {
      const remaining = pending.get(id)! - 1;
      pending.set(id, remaining);
      if (remaining === 0) queue.push(id);
    }
  }
  ensure(queue.length === tasks.length, "Task graph contains a cycle");
}

export function revisedTaskStates(state: FactorySnapshot, definitions: FactoryTaskDefinition[]): FactoryTaskState[] {
  ensure(definitions.length > 0 && unique(definitions.map(task => task.id)), "Empty or duplicate plan revision");
  ensure(!state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Cannot revise plan during an active attempt");
  const tasks = structuredClone(state.tasks);
  for (const definition of definitions) {
    const index = tasks.findIndex(task => task.definition.id === definition.id);
    if (index < 0) tasks.push({ definition, status: "queued", attempts: 0 });
    else {
      const current = tasks[index]!;
      ensure(current.status === "queued" && current.attempts === 0, "Cannot change an attempted or finished task");
      tasks[index] = { ...current, definition };
    }
  }
  ensure(tasks.length <= 100, "Task limit exceeded");
  validateGraph(tasks.map(task => task.definition));
  return tasks;
}

function gatePassed(task: FactoryTaskState, evidence: FactoryGateEvidence, expected: string, semantic = false): boolean {
  ensure(revision(expected) && evidence.revision === expected, "Stale gate evidence");
  const ids = evidence.results.map(r => r.criterionId);
  ensure(unique(ids) && ids.length === task.definition.criteria.length, "Incomplete or duplicate gate evidence");
  const results = new Map(evidence.results.map(r => [r.criterionId, r.status]));
  for (const criterion of task.definition.criteria) {
    const status = results.get(criterion.id);
    ensure(status === "passed" || status === "failed" || status === "unavailable", "Missing or invalid proof result");
  }
  return task.definition.criteria.every(c => c.proof.kind === "check" ? results.get(c.id) === "passed" : (results.get(c.id) === "passed" && task.manualApproval?.revision === expected && task.manualApproval.criterionIds.includes(c.id)) || (semantic && results.get(c.id) === "unavailable"));
}

function validateJudge(task: FactoryTaskState, evidence: FactoryJudgeEvidence, expected: string, gate: FactoryGateEvidence): void {
  ensure(revision(expected) && evidence.revision === expected, "Stale judge evidence");
  ensure(nonempty(evidence.judgeId) && evidence.judgeId !== task.workerId, "Judge must be independent of worker");
  ensure(["accept", "reject", "hold"].includes(evidence.verdict), "Invalid verdict");
  ensure(evidence.findings.every(nonempty) && (evidence.verdict === "accept" || evidence.findings.length > 0), "Invalid findings");
  const required = task.definition.criteria.filter(c => c.proof.kind === "manual" && gate.results.some(r => r.criterionId === c.id && r.status === "unavailable")).map(c => c.id);
  const proofs = evidence.semanticProofs ?? [];
  ensure(proofs.length === (evidence.verdict === "accept" && task.semanticReview ? required.length : 0) && unique(proofs.map(p => p.criterionId)) && proofs.every(p => required.includes(p.criterionId) && nonempty(p.rationale) && p.rationale.length <= 8192), "Missing or invalid semantic acceptance evidence");
}

export function assertIntegrationEvidence(task: FactoryTaskState, revision: string, gate: FactoryGateEvidence, judge: FactoryJudgeEvidence): void {
  ensure(task.status === "verified", "Task cannot be integrated");
  ensure(gatePassed(task, gate, revision, task.semanticReview === true), "Integration proof failed");
  validateJudge(task, judge, revision, gate);
  ensure(judge.verdict === "accept", "Integration is not approved");
}

function retryFeedback(task: FactoryTaskState): string | undefined {
  const criteria = (task.gate?.results ?? []).filter(result => result.status !== "passed").filter(result => {
    const criterion = task.definition.criteria.find(item => item.id === result.criterionId);
    return criterion?.proof.kind !== "manual";
  }).map(result => "Gate: " + (task.definition.criteria.find(item => item.id === result.criterionId)?.description ?? result.criterionId) + " — " + result.status);
  const feedback = [task.reason, ...(task.judge?.findings ?? []), task.reviewDiagnostic?.error, task.recoveryDiagnostic, ...criteria].filter(Boolean).join("\n");
  return (feedback || task.retryFeedback)?.slice(0, 32768);
}

function ready(task: FactoryTaskState, tasks: FactoryTaskState[]): boolean {
  return task.status === "queued" && task.attempts < factoryTaskAttemptLimit(task) &&
    task.definition.dependencies.every(id => tasks.some(dep => dep.definition.id === id && dep.status === "integrated"));
}

function reduce(state: FactorySnapshot, event: FactoryEvent, used: ReadonlySet<string>): void {
  ensure(state.phase !== "completed" && (state.phase !== "stopped" || event.type === "run.resumed"), "Factory is terminal");
  switch (event.type) {
    case "run.started":
      ensure(state.phase === "draft", "Factory already started");
      ensure(!state.pendingPlanRevision, "Pending plan revision requires owner decision");
      state.phase = "running";
      return;
    case "run.paused":
      ensure(state.phase === "running", "Factory is not running");
      state.phase = "paused";
      return;
    case "run.resumed":
      ensure(state.phase === "paused" || state.phase === "stopped", "Factory is not paused or stopped");
      ensure(!state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Active attempt requires reconciliation");
      if (state.phase === "stopped" && state.stoppedFrom === "draft") state.phase = "draft";
      else if (state.phase === "stopped" && state.pendingPlanRevision) state.phase = "paused";
      else {
        ensure(!state.pendingPlanRevision, "Pending plan revision requires owner decision");
        state.phase = "running";
      }
      delete state.stoppedFrom;
      return;
    case "run.recovered":
      ensure(state.phase === "running" || state.phase === "paused", "Factory is not recoverable");
      state.phase = "paused";
      for (const task of state.tasks) {
        if (task.status === "verified") {
          task.status = "held";
          task.reason = "Verified candidate requires worktree reconciliation";
        } else if (["running", "submitted", "review"].includes(task.status)) {
          task.status = "failed";
          task.reason = "Interrupted before durable completion";
        }
      }
      return;
    case "run.stopped":
      ensure(state.phase === "draft" || state.phase === "running" || state.phase === "paused", "Factory cannot stop");
      state.stoppedFrom = state.phase;
      state.phase = "stopped";
      return;
    case "run.completed":
      ensure(!state.pendingPlanRevision && state.phase === "running" && state.tasks.length > 0 && state.tasks.every(task => task.status === "integrated"), "Unfinished tasks or pending revision");
      state.phase = "completed";
      return;
    case "check.approved": {
      ensure(state.phase === "draft" && state.tasks.length === 0, "Checks are immutable after planning");
      const check = event.check;
      ensure(check && nonempty(check.id) && nonempty(check.description) && check.description.length <= 512 &&
        nonempty(check.executable) && Array.isArray(check.args) && check.args.length <= 64 &&
        check.args.every(arg => typeof arg === "string" && arg.length <= 4096 && !arg.includes("\0")) &&
        Number.isSafeInteger(check.timeoutMs) && check.timeoutMs > 0 && check.timeoutMs <= 30 * 60 * 1000, "Invalid approved check");
      const checks = state.checks ?? [];
      ensure(checks.length < 32 && !checks.some(item => item.id === check.id || item.description === check.description), "Duplicate check or registry full");
      state.checks = [...checks, check];
      return;
    }
    case "check.removed":
      ensure(state.phase === "draft" && state.tasks.length === 0, "Checks are immutable after planning");
      ensure(state.checks?.some(item => item.id === event.checkId), "Unknown approved check");
      state.checks = state.checks!.filter(item => item.id !== event.checkId);
      return;
    case "run.autonomous-acceptance":
      ensure(typeof event.enabled === "boolean" && !state.tasks.some(t => ["running", "submitted", "review", "verified"].includes(t.status)), "Cannot change acceptance policy during active attempt");
      state.autonomousAcceptance = event.enabled;
      return;
    case "run.auto-confirm":
      ensure(typeof event.enabled === "boolean" && !state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Cannot change confirmation policy during an active attempt");
      state.autoConfirmRequests = event.enabled;
      return;
    case "worker.saved": {
      ensure(!state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Cannot change workers during an active attempt");
      validateWorker(event.worker);
      const workers = state.workers ?? [];
      ensure(!factoryWorkers(state).some(worker => worker.id !== event.worker.id && worker.name.toLowerCase() === event.worker.name.toLowerCase()), "Duplicate worker name");
      const index = workers.findIndex(worker => worker.id === event.worker.id);
      if (index >= 0) workers[index] = event.worker;
      else {
        ensure(workers.length < 31, "Worker limit reached");
        workers.push(event.worker);
      }
      state.workers = workers;
      return;
    }
    case "plan.reset":
      ensure(state.phase === "draft" && state.tasks.length === 0, "Only an unplanned draft can reset planning");
      delete state.planDiscovery;
      delete state.lastPlanDiagnostic;
      return;
    case "plan.discovered": {
      const discovery = event.discovery;
      ensure(state.phase === "draft" && state.tasks.length === 0 && !state.planDiscovery && discovery &&
        revision(discovery.revision) && discovery.revision === state.definition.baseRevision &&
        nonempty(discovery.summary) && discovery.summary.length <= 32768 &&
        Number.isSafeInteger(discovery.timestamp) && discovery.timestamp >= 0 &&
        (discovery.tokens === null || Number.isSafeInteger(discovery.tokens) && discovery.tokens >= 0), "Invalid planning discovery");
      state.planDiscovery = discovery;
      return;
    }
    case "plan.invalid": {
      const diagnostic = event.diagnostic;
      ensure(diagnostic && nonempty(diagnostic.id) && (diagnostic.kind === "plan" || diagnostic.kind === "revision") &&
        Number.isSafeInteger(diagnostic.attempt) && diagnostic.attempt >= 1 && diagnostic.attempt <= 4 &&
        revision(diagnostic.revision) && Number.isSafeInteger(diagnostic.timestamp) && diagnostic.timestamp >= 0 &&
        typeof diagnostic.response === "string" && diagnostic.response.length <= 512 * 1024 &&
        nonempty(diagnostic.error) && diagnostic.error.length <= 2048 &&
        (diagnostic.tokens === null || Number.isSafeInteger(diagnostic.tokens) && diagnostic.tokens >= 0), "Invalid plan diagnostic");
      ensure(!state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Plan diagnostic requires idle tasks");
      state.lastPlanDiagnostic = diagnostic;
      return;
    }
    case "plan.revision-proposed":
      ensure(state.tasks.length > 0 && !state.pendingPlanRevision && nonempty(event.proposal.request) && event.proposal.request.length <= 32768, "Invalid or pending plan revision");
      revisedTaskStates(state, event.proposal.tasks);
      delete state.lastPlanDiagnostic;
      state.pendingPlanRevision = event.proposal;
      return;
    case "plan.revision-accepted":
      ensure(state.pendingPlanRevision, "No pending plan revision");
      state.tasks = revisedTaskStates(state, state.pendingPlanRevision.tasks);
      delete state.pendingPlanRevision;
      return;
    case "plan.revision-discarded":
      ensure(state.pendingPlanRevision, "No pending plan revision");
      delete state.pendingPlanRevision;
      return;
    case "tasks.added":
      ensure(!state.pendingPlanRevision && event.tasks.length > 0, "Empty task batch or pending revision");
      validateGraph([...state.tasks.map(task => task.definition), ...event.tasks]);
      delete state.lastPlanDiagnostic;
      state.tasks.push(...event.tasks.map(definition => ({ definition, status: "queued" as const, attempts: 0 })));
      return;
  }
  const task = state.tasks.find(item => item.definition.id === event.taskId);
  ensure(task, "Unknown task");
  if (event.type === "task.assigned") {
    ensure(task.status === "queued", "Only queued tasks can be assigned");
    ensure(event.workerId === null || factoryWorkers(state).some(worker => worker.id === event.workerId), "Unknown worker");
    if (event.workerId === null) delete task.assignedWorkerId;
    else task.assignedWorkerId = event.workerId;
    return;
  }
  if (event.type === "task.started") {
    ensure(!state.pendingPlanRevision && state.phase === "running" && ready(task, state.tasks), "Task cannot be dispatched");
    ensure(nonempty(event.attemptId) && nonempty(event.workerId) && !used.has(event.attemptId), "Invalid or reused attempt");
    ensure(!task.assignedWorkerId || task.assignedWorkerId === event.workerId, "Task assigned to another worker");
    task.attempts++;
    task.attemptId = event.attemptId;
    task.workerId = event.workerId;
    task.status = "running";
    return;
  }
  if (event.type === "task.retried") {
    ensure(state.phase === "running" && ["rejected", "failed", "held"].includes(task.status) && task.attempts < factoryTaskAttemptLimit(task), "Task cannot be retried");
    const feedback = retryFeedback(task);
    state.tasks[state.tasks.indexOf(task)] = { definition: task.definition, status: "queued", attempts: task.attempts, ...(task.assignedWorkerId ? { assignedWorkerId: task.assignedWorkerId } : {}), ...(task.extraAttempts ? { extraAttempts: task.extraAttempts } : {}), ...(task.replanAttempts ? { replanAttempts: task.replanAttempts } : {}), ...(feedback ? { retryFeedback: feedback } : {}) };
    return;
  }
  if (event.type === "task.cancelled") {
    ensure(["queued", "held", "failed", "rejected"].includes(task.status), "Task cannot be cancelled by journal");
    task.status = "cancelled";
    return;
  }
  if (event.type === "task.replan-attempted" || event.type === "task.replanned" || event.type === "task.replan-failed") {
    ensure(state.phase === "running" && state.definition.autonomy !== "strict-plan" && state.autoConfirmRequests === true && state.autonomousAcceptance === true && !state.pendingPlanRevision, "Automatic recovery is not authorized");
    ensure(!state.tasks.some(item => ["running", "submitted", "review", "verified"].includes(item.status)) && ["held", "failed", "rejected"].includes(task.status) && task.attempts >= factoryTaskAttemptLimit(task) && !task.extraAttempts, "Task is not eligible for replanning");
    ensure(task.definition.dependencies.every(id => state.tasks.some(item => item.definition.id === id && item.status === "integrated")), "Task dependencies are not integrated");
    if (event.type === "task.replan-attempted") {
      ensure((task.replanAttempts ?? 0) < 2, "Recovery replan limit reached");
      task.replanAttempts = (task.replanAttempts ?? 0) + 1;
    } else {
      ensure((task.replanAttempts ?? 0) > 0, "Recovery replan was not requested");
      if (event.type === "task.replan-failed") {
        ensure(nonempty(event.reason) && event.reason.length <= 2048, "Invalid recovery diagnostic");
        task.recoveryDiagnostic = event.reason;
      } else {
        ensure(nonempty(event.instruction) && event.instruction.length <= 32768 && event.instruction !== task.definition.instruction, "Invalid or unchanged recovery instruction");
        const feedback = retryFeedback(task);
        state.tasks[state.tasks.indexOf(task)] = { definition: { ...task.definition, instruction: event.instruction }, status: "queued", attempts: task.attempts, extraAttempts: 2, replanAttempts: task.replanAttempts!, ...(task.assignedWorkerId ? { assignedWorkerId: task.assignedWorkerId } : {}), ...(feedback ? { retryFeedback: feedback } : {}) };
      }
    }
    return;
  }
  ensure(task.attemptId === event.attemptId, "Stale attempt");
  switch (event.type) {
    case "task.submitted":
      ensure(task.status === "running" && revision(event.revision), "Invalid candidate submission");
      task.candidateRevision = event.revision;
      task.status = "submitted";
      return;
    case "task.manual-approved": {
      ensure(state.phase === "running" && !state.pendingPlanRevision && task.status === "held" && task.candidateRevision === event.revision && revision(event.revision), "Candidate is not awaiting owner approval");
      ensure(!state.tasks.some(item => ["running", "submitted", "review", "verified"].includes(item.status)), "Another attempt is active");
      const manualIds = task.definition.criteria.filter(c => c.proof.kind === "manual").map(c => c.id);
      ensure(manualIds.length > 0 && unique(event.criterionIds) && manualIds.length === event.criterionIds.length && manualIds.every(id => event.criterionIds.includes(id)), "Incomplete manual approval");
      ensure(task.gate?.revision === event.revision && task.gate.results.every(r => r.status === "passed" || (r.status === "unavailable" && manualIds.includes(r.criterionId))), "Automated checks must pass before manual approval");
      task.manualApproval = { revision: event.revision, criterionIds: [...event.criterionIds] };
      return;
    }
    case "task.recheck":
      ensure(state.phase === "running" && !state.pendingPlanRevision && task.status === "held" && task.candidateRevision && !state.tasks.some(t => ["running", "submitted", "review", "verified"].includes(t.status)), "Candidate cannot be rechecked");
      task.status = "submitted";
      task.rechecks = (task.rechecks ?? 0) + 1;
      delete task.reason;
      return;
    case "task.review-invalid":
      ensure((task.status === "review" || task.status === "verified") && revision(event.revision) && typeof event.response === "string" && event.response.length <= 512 * 1024 && nonempty(event.error) && event.error.length <= 2048, "Invalid review diagnostic");
      task.reviewDiagnostic = { revision: event.revision, response: event.response, error: event.error };
      return;
    case "task.gated":
      ensure((task.status === "submitted" || (task.status === "held" && task.manualApproval?.revision === task.candidateRevision)) && task.candidateRevision, "Task is not awaiting gate");
      if (state.autonomousAcceptance) task.semanticReview = true; else delete task.semanticReview;
      task.status = gatePassed(task, event.evidence, task.candidateRevision, task.semanticReview === true) ? "review" : "held";
      task.gate = event.evidence;
      return;
    case "task.judged":
      ensure(task.status === "review" && task.candidateRevision, "Task is not awaiting review");
      ensure(task.gate, "Gate evidence missing");
      validateJudge(task, event.evidence, task.candidateRevision, task.gate);
      delete task.reviewDiagnostic;
      delete task.reason;
      task.judge = event.evidence;
      task.status = event.evidence.verdict === "accept" ? "verified" : event.evidence.verdict === "reject" ? "rejected" : "held";
      return;
    case "task.held":
      ensure(["running", "submitted", "review", "verified"].includes(task.status) && nonempty(event.reason), "Invalid hold");
      task.status = "held";
      task.reason = event.reason;
      return;
    case "task.failed":
      ensure(["running", "submitted", "review"].includes(task.status) && nonempty(event.reason), "Invalid failure");
      task.status = "failed";
      task.reason = event.reason;
      return;
    case "task.integrated":
      ensure(state.phase === "running" && task.status === "verified" && revision(event.revision), "Task cannot be integrated");
      assertIntegrationEvidence(task, event.revision, event.gate, event.judge);
      task.integrationRevision = event.revision;
      delete task.reviewDiagnostic;
      delete task.reason;
      task.status = "integrated";
      return;
  }
  const unknown: never = event;
  throw new Error("Unknown event: " + String(unknown));
}

export class FactoryTaskJournal {
  private state: FactorySnapshot;
  private readonly records: FactoryEventRecord[] = [];
  private readonly used = new Set<string>();

  constructor(definition: FactoryDefinition) {
    ensure([definition.id, definition.name, definition.repositoryPath, definition.objective].every(nonempty) && revision(definition.baseRevision), "Invalid factory definition");
    ensure(["autonomous", "plan-first", "strict-plan"].includes(definition.autonomy), "Invalid autonomy");
    ensure(unique(definition.documents.map(d => d.id)), "Duplicate or empty document ID");
    for (const doc of definition.documents) {
      ensure(nonempty(doc.name) && /^[a-f0-9]{64}$/.test(doc.digest) && ["requirement", "reference", "artifact"].includes(doc.purpose), "Invalid document");
    }
    this.state = { definition: structuredClone(definition), phase: "draft", sequence: 0, tasks: [] };
  }

  get sequence(): number {
    return this.state.sequence;
  }

  snapshot(): FactorySnapshot {
    return structuredClone(this.state);
  }

  events(): FactoryEventRecord[] {
    return structuredClone(this.records);
  }

  dispatchable(): FactoryTaskDefinition[] {
    if (this.state.phase !== "running" || this.state.pendingPlanRevision) return [];
    return structuredClone(this.state.tasks.filter(task => ready(task, this.state.tasks)).map(task => task.definition));
  }

  append(event: FactoryEvent, timestamp = Date.now()): FactoryEventRecord {
    const record: FactoryEventRecord = { schemaVersion: 1, runId: this.state.definition.id, sequence: this.state.sequence + 1, timestamp, event };
    this.apply(record);
    return structuredClone(record);
  }

  private apply(record: FactoryEventRecord): void {
    ensure(record.schemaVersion === 1 && record.runId === this.state.definition.id && record.sequence === this.state.sequence + 1, "Invalid record identity or sequence");
    ensure(Number.isSafeInteger(record.timestamp) && record.timestamp >= 0, "Invalid timestamp");
    const next = structuredClone(this.state);
    const copy = structuredClone(record);
    reduce(next, copy.event, this.used);
    next.sequence = copy.sequence;
    this.state = next;
    this.records.push(copy);
    if (copy.event.type === "task.started") this.used.add(copy.event.attemptId);
  }

  static replay(definition: FactoryDefinition, records: readonly FactoryEventRecord[]): FactoryTaskJournal {
    const journal = new FactoryTaskJournal(definition);
    for (const record of records) journal.apply(record);
    return journal;
  }
}
