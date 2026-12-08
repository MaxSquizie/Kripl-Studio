import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactorySqliteStore } from "../dist/index.js";

const base = "a".repeat(40);
const candidate = "b".repeat(40);
const result = "c".repeat(40);
const definition = { id: "run", name: "Run", repositoryPath: "C:/project", baseRevision: base, objective: "Implement", autonomy: "plan-first", documents: [] };
const task = { id: "task", title: "Task", instruction: "Implement", dependencies: [], allowedPaths: ["src/"], criteria: [{ id: "c", description: "Test", proof: { kind: "check", checkId: "test" } }], maxAttempts: 2 };
const gate = revision => ({ revision, results: [{ criterionId: "c", status: "passed" }] });
const judge = revision => ({ revision, judgeId: "judge", verdict: "accept", findings: [] });
const intent = { previousRevision: base, event: { type: "task.integrated", taskId: "task", attemptId: "attempt", revision: result, gate: gate(result), judge: judge(result) } };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "kripl-intent-"));
  const path = join(dir, "run.sqlite");
  let store = new FactorySqliteStore(path);
  const reopen = () => { store.close(); store = new FactorySqliteStore(path); return store; };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.create(definition, { totalTokens: 1000 });
  for (const [sequence, event] of [
    { type: "tasks.added", tasks: [task] }, { type: "run.started" },
    { type: "task.started", taskId: "task", attemptId: "attempt", workerId: "worker" },
    { type: "task.submitted", taskId: "task", attemptId: "attempt", revision: candidate },
    { type: "task.gated", taskId: "task", attemptId: "attempt", evidence: gate(candidate) },
    { type: "task.judged", taskId: "task", attemptId: "attempt", evidence: judge(candidate) }
  ].entries()) store.append("run", sequence, event);
  return { store, path, reopen };
}

test("intent survives restart and finalizes an observed promoted ref once", t => {
  const f = fixture(t);
  assert.throws(() => f.store.append("run", 6, intent.event), /durable integration/);
  assert.throws(() => f.store.prepareIntegration("run", 6, { ...intent, previousRevision: candidate }), /base mismatch/);
  f.store.prepareIntegration("run", 6, intent);
  assert.throws(() => f.store.append("run", 6, { type: "run.paused" }), /Pending Git integration/);
  assert.throws(() => f.store.reserve("run", { id: "r", tokens: 1 }), /Pending Git integration/);
  assert.throws(() => f.store.recoverInterrupted("run", 6), /Pending Git integration/);
  const store = f.reopen();
  assert.deepEqual(store.pendingIntegration("run"), intent);
  assert.throws(() => store.reconcileIntegration("run", "d".repeat(40)), /Unexpected integration head/);
  assert.deepEqual(store.pendingIntegration("run"), intent);
  const state = store.reconcileIntegration("run", result);
  assert.equal(state.snapshot.tasks[0].status, "integrated");
  assert.equal(state.snapshot.sequence, 7);
  assert.equal(store.pendingIntegration("run"), null);
  assert.throws(() => store.reconcileIntegration("run", result), /No pending/);
});

test("unpromoted intent holds task without falsely recording integration", t => {
  const f = fixture(t);
  f.store.prepareIntegration("run", 6, intent);
  const store = f.reopen();
  assert.equal(store.reconcileIntegration("run", base).snapshot.tasks[0].status, "held");
  assert.equal(store.pendingIntegration("run"), null);
  assert.equal(store.append("run", 7, { type: "task.retried", taskId: "task" }).snapshot.tasks[0].status, "queued");
});

test("uncertain usage blocks starting a draft and stale attempts cannot resume", t => {
  const f = fixture(t);
  f.store.create({ ...definition, id: "draft" }, { totalTokens: 100 });
  f.store.reserve("draft", { id: "director", tokens: 20 });
  assert.equal(f.store.markUncertain("draft", "director").uncertain, 1);
  assert.throws(() => f.store.append("draft", 0, { type: "run.started" }), /Unreconciled/);
  f.store.settle("draft", "director", 15);
  assert.equal(f.store.append("draft", 0, { type: "run.started" }).snapshot.phase, "running");
});

test("migrates schema v1 without losing existing journal", t => {
  const f = fixture(t);
  const raw = new DatabaseSync(f.path);
  raw.exec("DROP TABLE factory_run_configurations; DROP TABLE factory_integration_intents; PRAGMA user_version = 1;");
  raw.close();
  const store = f.reopen();
  assert.equal(store.get("run").snapshot.sequence, 6);
  assert.equal(store.pendingIntegration("run"), null);
});
