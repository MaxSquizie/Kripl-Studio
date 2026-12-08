import type { FactoryDefinition, FactoryEvent, FactoryEventRecord, FactoryGateEvidence, FactoryJudgeEvidence, FactorySnapshot, FactoryTaskDefinition, FactoryTaskState, FactoryWorkerProfile, FactoryTaskReplacement, FactoryCriticStage, FactoryRetiredTask, FactoryCriterion } from "@kripl/core";
import { factoryTaskAttemptLimit, factoryCriticBlocks, FACTORY_MAX_TOKEN_LIMIT } from "@kripl/core";
import { createHash } from "node:crypto";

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

function preservesCriterion(criteria: readonly FactoryCriterion[], criterion: FactoryCriterion): boolean {
  return criteria.some(next => next.id === criterion.id && next.description === criterion.description && next.proof.kind === criterion.proof.kind && (next.proof.kind === "manual" || (criterion.proof.kind === "check" && next.proof.checkId === criterion.proof.checkId)));
}

function assertRetiredObligations(tasks: readonly FactoryTaskState[], retired: readonly FactoryRetiredTask[]): void {
  const active = new Map(tasks.map(task => [task.definition.id, task.definition]));
  const replacements = new Map(retired.map(item => [item.task.definition.id, item.completionTaskId]));
  const resolve = (id: string): string => {
    const seen = new Set<string>();
    while (replacements.has(id)) {
      ensure(!seen.has(id), "Replacement history contains a cycle");
      seen.add(id);
      id = replacements.get(id)!;
    }
    ensure(active.has(id), "Replacement obligation is missing");
    return id;
  };
  for (const item of retired) {
    const completionId = resolve(item.completionTaskId);
    const completion = active.get(completionId)!;
    ensure(item.task.definition.criteria.every(criterion => preservesCriterion(completion.criteria, criterion)), "Replacement completion must preserve every original criterion and proof");
    const ancestors = new Set<string>();
    const pending = [...completion.dependencies];
    while (pending.length) {
      const id = pending.pop()!;
      if (ancestors.has(id)) continue;
      ancestors.add(id);
      pending.push(...active.get(id)!.dependencies);
    }
    for (const id of [...item.task.definition.dependencies, ...item.replacementIds]) {
      const required = resolve(id);
      ensure(required === completionId || ancestors.has(required), "Replacement completion must retain all original prerequisites and replacement tasks");
    }
  }
}

export function revisedTaskStates(state: FactorySnapshot, definitions: FactoryTaskDefinition[], replacement?: FactoryTaskReplacement): FactoryTaskState[] {
  ensure(definitions.length > 0 && unique(definitions.map(task => task.id)), "Empty or duplicate plan revision");
  ensure(!state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Cannot revise plan during an active attempt");
  const retiredIds = new Set((state.retiredTasks ?? []).map(item => item.task.definition.id));
  ensure(definitions.every(task => !retiredIds.has(task.id)), "Retired task IDs cannot be reused");
  const tasks = structuredClone(state.tasks);
  if (replacement) {
    ensure(nonempty(replacement.reason) && replacement.reason.length <= 2048 && definitions.length <= 8, "Invalid replacement explanation or size");
    const old = tasks.find(task => task.definition.id === replacement.taskId);
    ensure(old && ["queued", "held", "failed", "rejected", "cancelled"].includes(old.status), "Only unfinished tasks can be replaced");
    const existing = new Set(tasks.map(task => task.definition.id));
    ensure(definitions.every(task => !existing.has(task.id) && !task.dependencies.includes(old.definition.id)), "Replacement requires fresh IDs and cannot depend on retired task");
    const completion = definitions.find(task => task.id === replacement.completionTaskId);
    ensure(completion, "Replacement completion task is missing");
    ensure(old.definition.criteria.every(criterion => preservesCriterion(completion.criteria, criterion)), "Replacement completion must preserve every original criterion and proof");
    if (definitions.length === 1) {
      ensure(completion.instruction.trim() !== old.definition.instruction.trim() || JSON.stringify(completion.allowedPaths) !== JSON.stringify(old.definition.allowedPaths) || JSON.stringify(completion.criteria) !== JSON.stringify(old.definition.criteria), "Replacement must materially change the implementation strategy");
    }
    const originalPrerequisites = old.definition.dependencies;
    const completionDependencies = definitions.filter(task => task.id !== completion.id).map(task => task.id);
    const fresh = definitions.map(definition => ({
      definition: {
        ...definition,
        dependencies: [...new Set([...definition.dependencies, ...originalPrerequisites, ...(definition.id === completion.id ? completionDependencies : [])])]
      },
      status: "queued" as const,
      attempts: 0
    }));
    const remaining = tasks.filter(task => task !== old);
    for (const task of remaining) {
      if (!task.definition.dependencies.includes(old.definition.id)) continue;
      ensure(task.status !== "integrated", "Cannot change dependencies of an integrated task");
      task.definition.dependencies = [...new Set(task.definition.dependencies.map(id => id === old.definition.id ? completion.id : id))];
      if (task.candidateRevision) {
        delete task.candidateRevision;
        delete task.manualApproval;
        delete task.gate;
        delete task.judge;
        delete task.reviewDiagnostic;
        task.reason = "Previous candidate invalidated by a changed prerequisite";
      }
    }
    remaining.splice(tasks.indexOf(old), 0, ...fresh);
    ensure(remaining.length <= 100, "Active task limit exceeded");
    validateGraph(remaining.map(task => task.definition));
    assertRetiredObligations(remaining, [...(state.retiredTasks ?? []), { task: old, replacementIds: definitions.map(task => task.id), completionTaskId: completion.id, reason: replacement.reason }]);
    return remaining;
  }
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
  assertRetiredObligations(tasks, state.retiredTasks ?? []);
  return tasks;
}

function gatePassed(task: FactoryTaskState, evidence: FactoryGateEvidence, expected: string, semantic = false): boolean {
  ensure(revision(expected) && evidence.revision === expected, "Stale gate evidence");
  ensure(evidence.results.every(result => result.diagnostic === undefined || typeof result.diagnostic === "string" && result.diagnostic.length <= 2048), "Invalid check diagnostic");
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
  }).map(result => "Gate: " + (task.definition.criteria.find(item => item.id === result.criterionId)?.description ?? result.criterionId) + " — " + result.status + (result.diagnostic ? "\n" + result.diagnostic : ""));
  const feedback = [task.reason, task.workerDiagnostic, ...(task.judge?.findings ?? []), task.reviewDiagnostic?.error, task.recoveryDiagnostic, ...criteria].filter(Boolean).join("\n");
  return (feedback || task.retryFeedback)?.slice(0, 32768);
}

export const CRITIC_STAGE_LIMITS = { plan: 6, product: 4 } as const;
export const CRITIC_REPAIR_LIMIT = 4;
export const CRITIC_FINAL_LIMIT = 4;

export function criticWindowAttempts(state: FactorySnapshot, stage: FactoryCriticStage | "repair" | "final"): number {
  const key = criticPlanKey(state.tasks);
  const window = stage === "repair" ? state.criticRepairWindow : stage === "final" ? state.criticFinalWindow : state.criticAttemptWindows?.[stage];
  return window?.key === key ? window.count : 0;
}

export function criticProbeKey(probe: import("@kripl/core").FactoryCriticProbeRequest): string {
  return JSON.stringify([probe.checkId, probe.input ?? null]);
}

export function criticPlanKey(tasks: readonly FactoryTaskState[]): string {
  return createHash("sha256").update(JSON.stringify(tasks.map(task => task.definition))).digest("hex");
}

export function criticPlanAllowsDispatch(state: FactorySnapshot): boolean {
  return Boolean(state.criticPlanRelease && state.autoConfirmRequests && state.autonomousAcceptance && state.definition.autonomy !== "strict-plan") ||
    Boolean(state.criticPlan && state.criticPlan.planKey === criticPlanKey(state.tasks) && !factoryCriticBlocks(state.criticPlan));
}

function criticIdle(state: FactorySnapshot): boolean {
  return state.criticEnabled === true && ["draft", "running", "paused"].includes(state.phase) && !state.pendingPlanRevision && !state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status));
}

function validateCriticAudit(state: FactorySnapshot, audit: import("@kripl/core").FactoryCriticAudit): void {
  const validText = (value: string, limit: number) => nonempty(value) && value.length <= limit;
  ensure(criticIdle(state) && ["plan", "product"].includes(audit.stage) && revision(audit.revision) && audit.planKey === criticPlanKey(state.tasks), "Invalid or stale Critic audit");
  ensure((state.criticAttempts?.[audit.stage] ?? 0) > 0 && state.tasks.length > 0, "Critic audit not started");
  ensure(audit.stage !== "product" || state.tasks.every(task => task.status === "integrated"), "Product audit requires integrated tasks");
  ensure(Array.isArray(audit.findings) && audit.findings.length <= 24 && audit.findings.every(f => ["blocking", "risk"].includes(f.severity) && ["inspection", "hypothesis"].includes(f.evidenceKind) && (f.evidenceKind !== "hypothesis" || f.severity === "risk") && validText(f.title, 512) && validText(f.evidence, 4096) && validText(f.reproduction, 4096) && validText(f.impact, 2048)), "Invalid Critic findings");
  ensure(Array.isArray(audit.limitations) && audit.limitations.length <= 24 && audit.limitations.every(value => validText(value, 2048)), "Invalid Critic limitations");
  ensure(Array.isArray(audit.probes) && audit.probes.length <= 8 && (audit.stage === "product" || audit.probes.length === 0) && audit.probes.every(probe => validText(probe.checkId, 128) && validText(probe.scenario, 1024) && ["passed", "failed", "unavailable"].includes(probe.status) && Number.isSafeInteger(probe.expectedExitCode) && probe.expectedExitCode >= 0 && probe.expectedExitCode <= 255 && Number.isSafeInteger(probe.durationMs) && probe.durationMs >= 0 && (probe.input === undefined || typeof probe.input === "string" && probe.input.length <= 4096) && (probe.stdout === undefined || typeof probe.stdout === "string" && probe.stdout.length <= 4096) && (probe.stderr === undefined || typeof probe.stderr === "string" && probe.stderr.length <= 4096) && (probe.status === "unavailable" || Number.isSafeInteger(probe.exitCode) && (probe.status === "passed") === (probe.exitCode === probe.expectedExitCode))), "Invalid Critic probe evidence");
}

function ready(task: FactoryTaskState, tasks: FactoryTaskState[]): boolean {
  return task.status === "queued" && task.attempts < factoryTaskAttemptLimit(task) &&
    task.definition.dependencies.every(id => tasks.some(dep => dep.definition.id === id && dep.status === "integrated"));
}

function reduce(state: FactorySnapshot, event: FactoryEvent, used: ReadonlySet<string>): void {
  ensure(state.phase !== "completed" && (state.phase !== "stopped" || event.type === "run.resumed" || event.type === "budget.changed"), "Factory is terminal");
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
      ensure(event.preserveCandidates === undefined || event.preserveCandidates === true, "Invalid recovery mode");
      state.phase = "paused";
      for (const task of state.tasks) {
        if (task.status === "verified" || (event.preserveCandidates && task.candidateRevision && ["submitted", "review"].includes(task.status))) {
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
      if (state.criticEnabled) ensure(!state.criticProductStale && state.criticProduct && !factoryCriticBlocks(state.criticProduct) && state.criticProduct.planKey === criticPlanKey(state.tasks) && state.criticFinalJudge?.verdict === "accept" && state.criticFinalJudge.revision === state.criticProduct.revision && state.criticFinalJudge.planKey === state.criticProduct.planKey, "Product requires Critic audit and final Judge acceptance");
      ensure(!state.pendingPlanRevision && state.phase === "running" && state.tasks.length > 0 && state.tasks.every(task => task.status === "integrated"), "Unfinished tasks or pending revision");
      state.phase = "completed";
      return;
    case "budget.changed": {
      ensure(!state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Cannot change budget during active attempt");
      const valid = (value: number | null) => value === null || Number.isSafeInteger(value) && value > 0 && value <= FACTORY_MAX_TOKEN_LIMIT;
      for (const settings of [event.previous, event.next]) {
        const { totalTokens, perTaskTokens } = settings.limits;
        ensure(valid(totalTokens) && (perTaskTokens === undefined || valid(perTaskTokens) && (totalTokens === null || perTaskTokens <= totalTokens)) && valid(settings.criticTokenBudget) && (totalTokens === null || settings.criticTokenBudget === null || settings.criticTokenBudget <= totalTokens), "Invalid budget settings");
      }
      if (/token budget|reserve token/i.test(state.criticDiagnostic ?? "")) {
        delete state.criticAttemptWindows;
        delete state.criticRepairWindow;
        delete state.criticFinalWindow;
      }
      return;
    }
    case "run.critic-enabled":
      ensure(!state.criticEnabled && !state.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Critic already enabled or task active");
      state.criticEnabled = true;
      state.criticAttempts = { plan: 0, product: 0 };
      state.criticRepairs = 0;
      return;
    case "critic.started": {
      ensure(criticIdle(state) && state.tasks.length > 0 && (event.stage === "plan" || event.stage === "product") && (event.stage !== "product" || state.tasks.every(task => task.status === "integrated")), "Invalid Critic stage");
      const attempts = state.criticAttempts ?? { plan: 0, product: 0 };
      const count = criticWindowAttempts(state, event.stage);
      ensure(count < CRITIC_STAGE_LIMITS[event.stage], "Critic audit limit reached for unchanged plan");
      state.criticAttemptWindows = { ...state.criticAttemptWindows, [event.stage]: { key: criticPlanKey(state.tasks), count: count + 1 } };
      state.criticAttempts = { ...attempts, [event.stage]: attempts[event.stage] + 1 };
      delete state.criticDiagnostic;
      return;
    }
    case "critic.probe-recorded": {
      const probe = event.probe;
      validateCriticAudit(state, { stage: "product", revision: event.revision, planKey: event.planKey, findings: [], limitations: [], probes: [probe] });
      ensure(probe.retest === undefined || probe.retest === true, "Invalid retest marker");
      ensure(probe.required === undefined || probe.required === true, "Invalid required marker");
      const check = state.checks?.find(item => item.id === probe.checkId);
      ensure(check && (probe.input === undefined || check.acceptsCriticInput === true) && (check.acceptsCriticInput || probe.expectedExitCode === 0), "Unapproved Critic experiment");
      ensure(Boolean(probe.required) === Boolean(check.requiredAtCompletion && probe.input === undefined && probe.expectedExitCode === 0), "Invalid mandatory check evidence");
      const pending = state.criticPendingProbes;
      const probes = pending?.revision === event.revision && pending.planKey === event.planKey ? pending.probes : [];
      ensure(probes.length < 8 && !probes.some(item => criticProbeKey(item) === criticProbeKey(probe)), "Duplicate or excessive Critic experiments");
      const required = state.criticRequiredProbes ?? [];
      const prior = required.find(item => criticProbeKey(item) === criticProbeKey(probe));
      if (prior) ensure(probe.retest && probe.expectedExitCode === prior.expectedExitCode, "Required experiment changed or not marked as a retest");
      if (probe.status === "failed" && !prior) {
        const { checkId, scenario, expectedExitCode, input } = probe;
        ensure(required.length < 8, "Regression experiment limit reached");
        state.criticRequiredProbes = [...required, { checkId, scenario, expectedExitCode, ...(input === undefined ? {} : { input }) }];
      }
      state.criticPendingProbes = { revision: event.revision, planKey: event.planKey, probes: [...probes, probe] };
      return;
    }
    case "critic.audited":
      validateCriticAudit(state, event.audit);
      if (event.audit.stage === "plan") state.criticPlan = event.audit;
      else {
        const pending = state.criticPendingProbes;
        const recorded = pending?.revision === event.audit.revision && pending.planKey === event.audit.planKey ? pending.probes : [];
        ensure(JSON.stringify(recorded) === JSON.stringify(event.audit.probes), "Product audit must contain the recorded host experiments");
        for (const prior of state.criticRequiredProbes ?? []) {
          ensure(event.audit.probes.some(probe => criticProbeKey(probe) === criticProbeKey(prior) && probe.expectedExitCode === prior.expectedExitCode && (probe.retest || probe.status === "failed")), "Required failed experiment was not repeated");
        }
        for (const check of state.checks ?? []) {
          if (check.requiredAtCompletion) ensure(event.audit.probes.some(probe => probe.checkId === check.id && probe.required && probe.input === undefined && probe.expectedExitCode === 0), "Mandatory final check missing");
        }
        state.criticProduct = event.audit;
        delete state.criticProductStale;
        delete state.criticPendingProbes;
        delete state.criticFinalJudge;
      }
      delete state.criticDiagnostic;
      return;
    case "critic.plan-released":
      ensure(criticIdle(state) && state.phase === "running" && state.autoConfirmRequests === true && state.autonomousAcceptance === true && state.definition.autonomy !== "strict-plan" && !state.criticPlanRelease && (state.criticAttempts?.plan ?? 0) > 0 && state.tasks.some(task => task.status !== "integrated") && revision(event.revision) && event.planKey === criticPlanKey(state.tasks) && nonempty(event.reason) && event.reason.length <= 2048, "Invalid advisory plan release");
      state.criticPlanRelease = { revision: event.revision, planKey: event.planKey, reason: event.reason };
      return;
    case "critic.repair-started":
      ensure(criticIdle(state) && criticWindowAttempts(state, "repair") < CRITIC_REPAIR_LIMIT, "Critic repair limit reached");
      state.criticRepairWindow = { key: criticPlanKey(state.tasks), count: criticWindowAttempts(state, "repair") + 1 };
      state.criticRepairs = (state.criticRepairs ?? 0) + 1;
      delete state.criticDiagnostic;
      return;
    case "critic.final-started":
      ensure(criticIdle(state) && !state.criticProductStale && state.criticProduct && !factoryCriticBlocks(state.criticProduct) && state.criticProduct.planKey === criticPlanKey(state.tasks) && state.tasks.every(task => task.status === "integrated") && criticWindowAttempts(state, "final") < CRITIC_FINAL_LIMIT, "Final Judge review limit or boundary");
      state.criticFinalWindow = { key: criticPlanKey(state.tasks), count: criticWindowAttempts(state, "final") + 1 };
      state.criticFinalAttempts = (state.criticFinalAttempts ?? 0) + 1;
      delete state.criticDiagnostic;
      return;
    case "critic.final-judged": {
      const evidence = event.evidence;
      ensure((state.criticFinalAttempts ?? 0) > 0 && criticIdle(state) && !state.criticProductStale && state.criticProduct && !factoryCriticBlocks(state.criticProduct) && state.tasks.every(task => task.status === "integrated") && evidence.revision === state.criticProduct.revision && evidence.planKey === criticPlanKey(state.tasks) && evidence.planKey === state.criticProduct.planKey && nonempty(evidence.judgeId), "Invalid final review boundary");
      ensure(["accept", "reject", "hold"].includes(evidence.verdict) && Array.isArray(evidence.findings) && evidence.findings.length <= 64 && evidence.findings.every(value => nonempty(value) && value.length <= 8192) && (evidence.verdict === "accept" ? evidence.findings.length === 0 && evidence.semanticProofs?.length === 1 && evidence.semanticProofs[0]?.criterionId === "objective" && nonempty(evidence.semanticProofs[0].rationale) : evidence.findings.length > 0 && !evidence.semanticProofs?.length), "Invalid final Judge evidence");
      state.criticFinalJudge = evidence;
      delete state.criticDiagnostic;
      return;
    }
    case "critic.diagnostic":
      ensure(criticIdle(state) && nonempty(event.reason) && event.reason.length <= 2048, "Invalid Critic diagnostic");
      state.criticDiagnostic = event.reason;
      return;
    case "check.approved": {
      const check = event.check;
      ensure((state.phase === "draft" && state.tasks.length === 0) || (criticIdle(state) && check.criticOnly === true), "Checks are immutable after planning");
      ensure((check.criticOnly === undefined || typeof check.criticOnly === "boolean") && (check.acceptsCriticInput === undefined || typeof check.acceptsCriticInput === "boolean") && (!check.acceptsCriticInput || check.criticOnly === true), "Invalid Critic check authorization");
      ensure(check && nonempty(check.id) && nonempty(check.description) && check.description.length <= 512 &&
        nonempty(check.executable) && Array.isArray(check.args) && check.args.length <= 64 &&
        check.args.every(arg => typeof arg === "string" && arg.length <= 4096 && !arg.includes("\0")) &&
        Number.isSafeInteger(check.timeoutMs) && check.timeoutMs > 0 && check.timeoutMs <= 30 * 60 * 1000, "Invalid approved check");
      ensure(check.requiredAtCompletion === undefined || typeof check.requiredAtCompletion === "boolean" && (!check.requiredAtCompletion || state.criticEnabled === true && !check.acceptsCriticInput), "Mandatory final checks require Critic and a fixed command");
      const checks = state.checks ?? [];
      const mandatoryKeys = new Set([...(state.criticRequiredProbes ?? []).map(criticProbeKey), ...checks.filter(item => item.requiredAtCompletion).map(item => JSON.stringify([item.id, null])), ...(check.requiredAtCompletion ? [JSON.stringify([check.id, null])] : [])]);
      ensure(mandatoryKeys.size <= 8 && (!check.requiredAtCompletion || !state.criticPendingProbes), "No capacity for another mandatory check during this audit");
      ensure(checks.length < 32 && !checks.some(item => item.id === check.id || item.description === check.description), "Duplicate check or registry full");
      state.checks = [...checks, check];
      if (check.criticOnly && state.criticProduct) { state.criticProductStale = true; delete state.criticFinalJudge; }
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
      revisedTaskStates(state, event.proposal.tasks, event.proposal.replacement);
      delete state.lastPlanDiagnostic;
      state.pendingPlanRevision = event.proposal;
      return;
    case "plan.revision-accepted":
      ensure(state.pendingPlanRevision, "No pending plan revision");
      const proposal = state.pendingPlanRevision;
      const revised = revisedTaskStates(state, proposal.tasks, proposal.replacement);
      if (proposal.replacement) {
        const old = state.tasks.find(task => task.definition.id === proposal.replacement!.taskId)!;
        state.retiredTasks = [...(state.retiredTasks ?? []), {
          task: structuredClone(old), replacementIds: proposal.tasks.map(task => task.id),
          completionTaskId: proposal.replacement.completionTaskId, reason: proposal.replacement.reason
        }];
      }
      state.tasks = revised;
      delete state.pendingPlanRevision;
      return;
    case "plan.revision-discarded":
      ensure(state.pendingPlanRevision, "No pending plan revision");
      delete state.pendingPlanRevision;
      return;
    case "tasks.added":
      ensure(!state.pendingPlanRevision && event.tasks.length > 0, "Empty task batch or pending revision");
      ensure(event.tasks.every(task => !state.retiredTasks?.some(item => item.task.definition.id === task.id)), "Retired task IDs cannot be reused");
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
    if (state.criticEnabled) ensure(criticPlanAllowsDispatch(state), "Task plan requires Critic audit");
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
    state.tasks[state.tasks.indexOf(task)] = { definition: task.definition, status: "queued", attempts: task.attempts, ...(task.assignedWorkerId ? { assignedWorkerId: task.assignedWorkerId } : {}), ...(task.extraAttempts ? { extraAttempts: task.extraAttempts } : {}), ...(task.replanAttempts ? { replanAttempts: task.replanAttempts } : {}), ...(task.graphRecoveryFailures ? { graphRecoveryFailures: task.graphRecoveryFailures } : {}), ...(feedback ? { retryFeedback: feedback } : {}) };
    return;
  }
  if (event.type === "task.cancelled") {
    ensure(["queued", "held", "failed", "rejected"].includes(task.status), "Task cannot be cancelled by journal");
    task.status = "cancelled";
    return;
  }
  if (event.type === "task.graph-recovery-failed") {
    ensure(state.phase === "running" && state.definition.autonomy !== "strict-plan" && state.autoConfirmRequests === true && state.autonomousAcceptance === true && !state.pendingPlanRevision, "Automatic graph recovery is not authorized");
    ensure(!state.tasks.some(item => ["running", "submitted", "review", "verified"].includes(item.status)) && ["queued", "held", "failed", "rejected", "cancelled"].includes(task.status), "Graph recovery requires an idle unfinished task");
    ensure(nonempty(event.reason) && event.reason.length <= 2048, "Invalid graph recovery diagnostic");
    ensure(event.response === undefined || (typeof event.response === "string" && event.response.length <= 32768), "Invalid rejected recovery response");
    task.graphRecoveryFailures = (task.graphRecoveryFailures ?? 0) + 1;
    task.recoveryDiagnostic = event.reason;
    if (event.response !== undefined) task.graphRecoveryResponse = event.response;
    else delete task.graphRecoveryResponse;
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
        state.tasks[state.tasks.indexOf(task)] = { definition: { ...task.definition, instruction: event.instruction }, status: "queued", attempts: task.attempts, extraAttempts: 2, replanAttempts: task.replanAttempts!, ...(task.graphRecoveryFailures ? { graphRecoveryFailures: task.graphRecoveryFailures } : {}), ...(task.assignedWorkerId ? { assignedWorkerId: task.assignedWorkerId } : {}), ...(feedback ? { retryFeedback: feedback } : {}) };
      }
    }
    return;
  }
  ensure(task.attemptId === event.attemptId, "Stale attempt");
  switch (event.type) {
    case "task.submitted":
      ensure(task.status === "running" && revision(event.revision), "Invalid candidate submission");
      task.candidateRevision = event.revision;
      if (event.workerDiagnostic !== undefined) {
        ensure(nonempty(event.workerDiagnostic) && event.workerDiagnostic.length <= 4096, "Invalid worker diagnostic");
        task.workerDiagnostic = event.workerDiagnostic;
      }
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
      ensure(task.definition.dependencies.every(id => state.tasks.some(item => item.definition.id === id && item.status === "integrated")), "Candidate dependencies are not integrated");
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
    if (this.state.criticEnabled && !criticPlanAllowsDispatch(this.state)) return [];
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
