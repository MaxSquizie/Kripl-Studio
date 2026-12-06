import assert from "node:assert/strict";
import test from "node:test";
import { FactoryTaskJournal, FactoryModelPool } from "../dist/index.js";

const base = "a".repeat(40);
const candidate = "b".repeat(40);
const definition = { id: "run", name: "Factory", repositoryPath: "C:/project", baseRevision: base, objective: "Implement feature", autonomy: "plan-first", documents: [] };
const task = (id, dependencies = [], maxAttempts = 2) => ({
  id, title: id, instruction: "Implement " + id, dependencies, allowedPaths: ["src/"],
  criteria: [{ id: "c", description: "Tests pass", proof: { kind: "check", checkId: "test" } }], maxAttempts
});
const gate = (revision = candidate, status = "passed") => ({ revision, results: [{ criterionId: "c", status }] });
const judge = (revision = candidate, judgeId = "judge", verdict = "accept") => ({ revision, judgeId, verdict, findings: verdict === "accept" ? [] : ["Defect"] });
function journal(tasks = [task("a"), task("b", ["a"])]) {
  const j = new FactoryTaskJournal(definition);
  j.append({ type: "tasks.added", tasks });
  j.append({ type: "run.started" });
  return j;
}
function start(j, id = "a", attemptId = "attempt-1") {
  j.append({ type: "task.started", taskId: id, attemptId, workerId: "worker" });
}
function submit(j, id = "a", attemptId = "attempt-1") {
  j.append({ type: "task.submitted", taskId: id, attemptId, revision: candidate });
}
function verify(j) {
  start(j);
  submit(j);
  j.append({ type: "task.gated", taskId: "a", attemptId: "attempt-1", evidence: gate() });
  j.append({ type: "task.judged", taskId: "a", attemptId: "attempt-1", evidence: judge() });
}
test("rejects cyclic and missing dependencies atomically", () => {
  const j = new FactoryTaskJournal(definition);
  assert.throws(() => j.append({ type: "tasks.added", tasks: [task("a", ["b"]), task("b", ["a"])] }), /cycle/);
  assert.throws(() => j.append({ type: "tasks.added", tasks: [task("a", ["missing"])] }), /Unknown dependency/);
  assert.equal(j.snapshot().sequence, 0);
  assert.deepEqual(j.events(), []);
});
test("dependencies wait for integrated results, not review alone", () => {
  const j = journal();
  assert.deepEqual(j.dispatchable().map(t => t.id), ["a"]);
  assert.throws(() => start(j, "b"), /cannot be dispatched/);
  verify(j);
  assert.deepEqual(j.dispatchable(), []);
  assert.throws(() => j.append({ type: "task.integrated", taskId: "a", attemptId: "attempt-1", revision: base, gate: gate(), judge: judge() }), /Stale gate/);
  j.append({ type: "task.integrated", taskId: "a", attemptId: "attempt-1", revision: candidate, gate: gate(), judge: judge() });
  assert.deepEqual(j.dispatchable().map(t => t.id), ["b"]);
});
test("gate requires complete exact evidence and independent judge", () => {
  const j = journal();
  start(j);
  submit(j);
  assert.throws(() => j.append({ type: "task.gated", taskId: "a", attemptId: "attempt-1", evidence: { revision: candidate, results: [] } }), /Incomplete/);
  assert.throws(() => j.append({ type: "task.gated", taskId: "a", attemptId: "attempt-1", evidence: gate(base) }), /Stale/);
  j.append({ type: "task.gated", taskId: "a", attemptId: "attempt-1", evidence: gate() });
  assert.throws(() => j.append({ type: "task.judged", taskId: "a", attemptId: "attempt-1", evidence: judge(candidate, "worker") }), /independent/);
  assert.throws(() => j.append({ type: "task.judged", taskId: "a", attemptId: "attempt-1", evidence: judge(base) }), /Stale/);
});
test("manual and unavailable proof never count as verified", () => {
  for (const manual of [false, true]) {
    const spec = task("a");
    if (manual) spec.criteria[0].proof = { kind: "manual" };
    const j = journal([spec]);
    start(j);
    submit(j);
    j.append({ type: "task.gated", taskId: "a", attemptId: "attempt-1", evidence: gate(candidate, manual ? "passed" : "unavailable") });
    assert.equal(j.snapshot().tasks[0].status, "held");
  }
});
test("attempt IDs fence late events and retry limits", () => {
  const j = journal([task("a")]);
  start(j);
  j.append({ type: "task.failed", taskId: "a", attemptId: "attempt-1", reason: "Timeout" });
  j.append({ type: "task.retried", taskId: "a" });
  assert.throws(() => start(j), /reused attempt/);
  start(j, "a", "attempt-2");
  assert.throws(() => submit(j), /Stale attempt/);
  j.append({ type: "task.failed", taskId: "a", attemptId: "attempt-2", reason: "Timeout" });
  assert.throws(() => j.append({ type: "task.retried", taskId: "a" }), /cannot be retried/);
});
test("pause and stop block dispatch; resume preserves tasks and draft approval", () => {
  const j = journal();
  j.append({ type: "run.paused" });
  assert.deepEqual(j.dispatchable(), []);
  assert.throws(() => start(j), /cannot be dispatched/);
  j.append({ type: "run.resumed" });
  j.append({ type: "run.stopped" });
  assert.throws(() => start(j), /terminal/);
  const before = j.snapshot().tasks;
  j.append({ type: "run.resumed" });
  assert.deepEqual(j.snapshot().tasks, before);
  assert.deepEqual(j.dispatchable().map(task => task.id), ["a"]);
  const draft = new FactoryTaskJournal(definition);
  draft.append({ type: "tasks.added", tasks: [task("a")] });
  draft.append({ type: "run.stopped" });
  draft.append({ type: "run.resumed" });
  assert.equal(draft.snapshot().phase, "draft");
  assert.deepEqual(draft.dispatchable(), []);
});
test("replay reconstructs state and rejects missing and foreign records", () => {
  const j = journal();
  verify(j);
  assert.deepEqual(FactoryTaskJournal.replay(definition, j.events()).snapshot(), j.snapshot());
  assert.throws(() => FactoryTaskJournal.replay(definition, j.events().slice(1)), /sequence/);
  const records = j.events();
  records[0].runId = "other";
  assert.throws(() => FactoryTaskJournal.replay(definition, records), /identity/);
  const snapshot = j.snapshot();
  snapshot.tasks[0].status = "integrated";
  assert.equal(j.snapshot().tasks[0].status, "verified");
});
const model = (id, group = "gpu", roles = ["worker", "judge"]) => ({ id, connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: id }, resourceGroup: group, maxConcurrent: 2, roles, capabilities: ["tools"] });
const request = { role: "worker", requiredCapabilities: ["tools"] };
test("shared capacity and explicit assignment without silent fallback", () => {
  const pool = new FactoryModelPool([model("a"), model("b"), model("c", "cpu")], [{ id: "gpu", maxConcurrent: 1 }, { id: "cpu", maxConcurrent: 1 }]);
  assert.equal(pool.acquire(request), null);
  for (const id of ["a", "b", "c"]) pool.setAvailable(id, true);
  const a = pool.acquire(request);
  assert.equal(a.model.id, "a");
  assert.equal(pool.acquire({ ...request, preferredModelId: "b" }), null);
  assert.equal(pool.acquire(request).model.id, "c");
  assert.equal(pool.acquire(request), null);
  assert.equal(pool.release(a.id), true);
  assert.equal(pool.release(a.id), false);
  assert.equal(pool.acquire({ ...request, preferredModelId: "b" }).model.id, "b");
});
test("routing respects capabilities, roles, availability and loopback policy", () => {
  const pool = new FactoryModelPool([model("a", "gpu", ["judge"])], [{ id: "gpu", maxConcurrent: 2 }]);
  pool.setAvailable("a", true);
  assert.equal(pool.acquire(request), null);
  assert.equal(pool.acquire({ role: "judge", requiredCapabilities: ["images"] }), null);
  pool.setAvailable("a", false);
  assert.equal(pool.acquire({ role: "judge", requiredCapabilities: [] }), null);
  const remote = model("remote");
  remote.connection.endpoint = "https://example.com/v1";
  assert.throws(() => new FactoryModelPool([remote], [{ id: "gpu", maxConcurrent: 1 }]), /loopback/);
});


test("replacement revisions retain prior acceptance obligations and history across replay and subsequent graph edits", () => {
  const j = journal([task("a"), task("b", ["a"])]);
  start(j);
  j.append({ type: "task.failed", taskId: "a", attemptId: "attempt-1", reason: "Timeout" });
  const proposal = { request: "Decompose", replacement: { taskId: "a", completionTaskId: "finish", reason: "Split the timed-out task" }, tasks: [task("part"), task("finish")] };
  const weakened = structuredClone(proposal);
  weakened.tasks[1].criteria[0].proof = { kind: "manual" };
  assert.throws(() => j.append({ type: "plan.revision-proposed", proposal: weakened }), /preserve every original criterion/);
  const cyclic = structuredClone(proposal);
  cyclic.tasks[0].dependencies = ["finish"];
  assert.throws(() => j.append({ type: "plan.revision-proposed", proposal: cyclic }), /cycle/);
  j.append({ type: "plan.revision-proposed", proposal });
  j.append({ type: "plan.revision-accepted" });
  assert.equal(j.snapshot().retiredTasks[0].task.status, "failed");
  assert.deepEqual(j.dispatchable().map(item => item.id), ["part"]);
  assert.deepEqual(j.snapshot().tasks.find(item => item.definition.id === "b").definition.dependencies, ["finish"]);
  assert.throws(() => j.append({ type: "plan.revision-proposed", proposal: { request: "Bypass", tasks: [task("finish")] } }), /retain all original prerequisites/);
  assert.throws(() => j.append({ type: "plan.revision-proposed", proposal: { request: "Reuse", tasks: [task("a")] } }), /Retired task IDs/);
  assert.throws(() => submit(j, "a"), /Unknown task/);
  assert.deepEqual(FactoryTaskJournal.replay(definition, j.events()).snapshot(), j.snapshot());
});
