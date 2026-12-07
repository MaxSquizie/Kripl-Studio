import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactorySqliteStore } from "../dist/index.js";

const base = "a".repeat(40);
const definition = { id: "run", name: "Factory", repositoryPath: "C:/project", baseRevision: base, objective: "Implement feature", autonomy: "plan-first", documents: [] };
const task = id => ({ id, title: id, instruction: id, dependencies: [], allowedPaths: ["src/"], criteria: [{ id: "proof", description: "Test", proof: { kind: "check", checkId: "test" } }], maxAttempts: 2 });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "kripl-factory-"));
  const path = join(dir, "factory.sqlite");
  const stores = new Set();
  const open = () => {
    const store = new FactorySqliteStore(path);
    stores.add(store);
    return store;
  };
  const close = store => { store.close(); stores.delete(store); };
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, open, close };
}

function start(store) {
  store.create(definition, { totalTokens: 100, perTaskTokens: 60 });
  store.append("run", 0, { type: "tasks.added", tasks: [task("a"), task("b")] });
  store.append("run", 1, { type: "run.started" });
  store.append("run", 2, { type: "task.started", taskId: "a", attemptId: "attempt-a", workerId: "worker" });
}

test("durable replay and stale writer rejection across connections", t => {
  const f = fixture(t);
  const a = f.open();
  start(a);
  const b = f.open();
  assert.equal(b.get("run").snapshot.sequence, 3);
  const paused = a.append("run", 3, { type: "run.paused" });
  assert.throws(() => b.append("run", 3, { type: "run.stopped" }), /Stale factory sequence/);
  assert.deepEqual(b.get("run"), paused);
  f.close(a);
  f.close(b);
  const c = f.open();
  assert.deepEqual(c.get("run"), paused);
  assert.deepEqual(c.listIds(), ["run"]);
  assert.throws(() => c.create(definition, { totalTokens: 100 }), /constraint/i);
  assert.deepEqual(c.get("run"), paused);
});

test("database failure cannot advance cached or persisted journal", t => {
  const f = fixture(t);
  const store = f.open();
  start(store);
  const before = store.get("run");
  const raw = new DatabaseSync(f.path);
  raw.exec("CREATE TRIGGER reject_event BEFORE INSERT ON factory_events BEGIN SELECT RAISE(ABORT, 'rejected'); END;");
  assert.throws(() => store.append("run", 3, { type: "run.paused" }), /rejected/);
  assert.deepEqual(store.get("run"), before);
  raw.exec("DROP TRIGGER reject_event");
  raw.close();
  assert.equal(store.append("run", 3, { type: "run.paused" }).snapshot.sequence, 4);
});

test("reservations enforce task and run budgets, settlement is idempotent and accounts for overruns", t => {
  const f = fixture(t);
  const a = f.open();
  start(a);
  const b = f.open();
  const attempt = { taskId: "a", attemptId: "attempt-a" };
  assert.equal(a.reserve("run", { id: "r1", tokens: 50, attempt }).remaining, 50);
  assert.throws(() => b.reserve("run", { id: "r2", tokens: 11, attempt }), /Task token budget/);
  assert.throws(() => b.reserve("run", { id: "r3", tokens: 51 }), /Factory token budget/);
  assert.throws(() => b.reserve("run", { id: "stale", tokens: 1, attempt: { ...attempt, attemptId: "old" } }), /active attempt/);
  assert.equal(b.reserve("run", { id: "r4", tokens: 50 }).remaining, 0);
  assert.equal(a.settle("run", "r1", 70).spent, 70);
  assert.equal(b.settle("run", "r1", 70).spent, 70);
  assert.throws(() => a.settle("run", "r1", 69), /Conflicting settlement/);
  const final = b.settle("run", "r4", 40);
  assert.deepEqual(final, { limit: 100, spent: 110, reserved: 0, uncertain: 0, remaining: 0 });
  assert.throws(() => a.reserve("run", { id: "r5", tokens: 1 }), /Factory token budget/);
});

test("recovery pauses run, fences active tasks and retains unknown spend", t => {
  const f = fixture(t);
  const a = f.open();
  start(a);
  a.reserve("run", { id: "r1", tokens: 20, attempt: { taskId: "a", attemptId: "attempt-a" } });
  f.close(a);
  const b = f.open();
  const recovered = b.recoverInterrupted("run", 3);
  assert.equal(recovered.snapshot.phase, "paused");
  assert.equal(recovered.snapshot.tasks[0].status, "failed");
  assert.equal(recovered.snapshot.tasks[1].status, "queued");
  assert.equal(recovered.budget.reserved, 20);
  assert.equal(recovered.budget.uncertain, 1);
  assert.deepEqual(b.listReservations("run"), [{ id: "r1", tokens: 20, state: "uncertain", attempt: { taskId: "a", attemptId: "attempt-a" } }]);
  assert.throws(() => b.append("run", 4, { type: "run.resumed" }), /Unreconciled/);
  assert.throws(() => b.append("run", 4, { type: "task.submitted", taskId: "a", attemptId: "attempt-a", revision: base }), /Invalid candidate/);
  assert.equal(b.settle("run", "r1", 15).spent, 15);
  assert.deepEqual(b.listReservations("run"), [{ id: "r1", tokens: 20, state: "settled", actualTokens: 15, attempt: { taskId: "a", attemptId: "attempt-a" } }]);
  b.append("run", 4, { type: "run.resumed" });
  b.append("run", 5, { type: "task.retried", taskId: "a" });
  assert.throws(() => b.append("run", 6, { type: "task.started", taskId: "a", attemptId: "attempt-a", workerId: "worker" }), /reused attempt/);
  assert.equal(b.append("run", 6, { type: "task.started", taskId: "a", attemptId: "attempt-new", workerId: "worker" }).snapshot.tasks[0].attempts, 2);
});

test("terminal run preserves unsettled usage and accepts late settlement", t => {
  const f = fixture(t);
  const a = f.open();
  start(a);
  a.reserve("run", { id: "r1", tokens: 20 });
  a.append("run", 3, { type: "run.stopped" });
  const result = a.recoverInterrupted("run", 4);
  assert.equal(result.snapshot.phase, "stopped");
  assert.equal(result.budget.uncertain, 1);
  assert.throws(() => a.reserve("run", { id: "r2", tokens: 1 }), /not running/);
  assert.equal(a.settle("run", "r1", 30).spent, 30);
});

test("unknown schema and corrupt journal fail closed", t => {
  const f = fixture(t);
  const a = f.open();
  start(a);
  f.close(a);
  const raw = new DatabaseSync(f.path);
  raw.exec("DELETE FROM factory_events WHERE sequence = 2");
  raw.close();
  const b = f.open();
  assert.throws(() => b.get("run"), /sequence/);
  f.close(b);
  const future = new DatabaseSync(f.path);
  future.exec("PRAGMA user_version = 99");
  future.close();
  assert.throws(() => f.open(), /Unsupported factory database schema/);
});


test("idle uncertain reservations are estimated only in opt-in unattended mode and corrected by authoritative usage", t => {
  const f = fixture(t);
  const store = f.open();
  start(store);
  store.reserve("run", { id: "unknown", tokens: 20, attempt: { taskId: "a", attemptId: "attempt-a" } });
  store.markUncertain("run", "unknown");
  store.append("run", 3, { type: "task.held", taskId: "a", attemptId: "attempt-a", reason: "Unknown usage" });
  assert.throws(() => store.settleIdleUncertainEstimates("run"), /not authorized/);
  store.append("run", 4, { type: "run.auto-confirm", enabled: true });
  store.append("run", 5, { type: "run.autonomous-acceptance", enabled: true });
  const budget = store.settleIdleUncertainEstimates("run");
  assert.equal(budget.estimated, 20);
  assert.equal(budget.uncertain, 0);
  assert.equal(store.listReservations("run")[0].actualTokens, undefined);
  assert.equal(store.listReservations("run")[0].estimatedTokens, 20);
  f.close(store);
  const reopened = f.open();
  assert.equal(reopened.get("run").budget.estimated, 20);
  const corrected = reopened.settle("run", "unknown", 35);
  assert.equal(corrected.spent, 35);
  assert.equal(corrected.estimated, undefined);
  assert.equal(reopened.listReservations("run")[0].actualTokens, 35);
});


test("changing durable budgets retains charged and estimated usage across reopen and cannot authorize unlimited external inference", t => {
  const f = fixture(t);
  const a = f.open();
  const role = { reservationTokens: 20, timeoutMs: 10000 };
  const configuration = { workspaceRoot: "C:/factory", models: [{ id: "local", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "local" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["director", "worker", "judge", "critic"], capabilities: ["tools"] }], resourceGroups: [{ id: "gpu", maxConcurrent: 1 }], coordinator: { approvedCheckIds: [], maxPlanRepairs: 1, roles: { director: role, worker: role, judge: role, critic: role }, criticTokenBudget: 40 } };
  const external = { ...configuration, models: [{ ...configuration.models[0], connection: { endpoint: "https://api.example.com/v1", modelId: "paid" } }] };
  assert.throws(() => a.create({ ...definition, id: "external" }, { totalTokens: null }, external), /exclusively local/);
  const created = a.create(definition, { totalTokens: 100, perTaskTokens: 60 }, configuration);
  a.reserve("run", { id: "critic", tokens: 40, role: "critic" });
  assert.throws(() => a.updateBudget("run", created.snapshot.sequence, { limits: { totalTokens: null }, criticTokenBudget: null }), /Unsettled/);
  a.settleEstimated("run", "critic", 40);
  assert.throws(() => a.reserve("run", { id: "blocked", tokens: 20, role: "critic" }), /Critic token budget/);
  const before = a.get("run");
  const extended = a.updateBudget("run", before.snapshot.sequence, { limits: { totalTokens: 200, perTaskTokens: 60 }, criticTokenBudget: 80 });
  assert.equal(extended.budget.spent, 40);
  assert.equal(extended.budget.remaining, 160);
  assert.equal(a.configuration("run").coordinator.criticTokenBudget, 80);
  const unlimited = a.updateBudget("run", extended.snapshot.sequence, { limits: { totalTokens: null }, criticTokenBudget: null });
  assert.equal(unlimited.budget.remaining, null);
  assert.equal(unlimited.budget.estimated, 40);
  assert.equal(unlimited.budget.criticSpent, 40);
  assert.equal(a.configuration("run").coordinator.criticTokenBudget, undefined);
  assert.throws(() => a.updateBudget("run", extended.snapshot.sequence, { limits: { totalTokens: 200 }, criticTokenBudget: null }), /Stale factory sequence/);
  f.close(a);
  const b = f.open();
  assert.deepEqual(b.get("run"), unlimited);
  assert.equal(b.reserve("run", { id: "new", tokens: 1000, role: "critic" }).remaining, null);
  b.settle("run", "new", 1000);
  assert.equal(b.get("run").budget.spent, 1040);
  assert.throws(() => b.updateBudget("run", unlimited.snapshot.sequence, { limits: { totalTokens: 1000 }, criticTokenBudget: null }), /below charged usage/);
  const capped = b.updateBudget("run", unlimited.snapshot.sequence, { limits: { totalTokens: 1200 }, criticTokenBudget: null });
  assert.equal(capped.budget.remaining, 160);
});


test("durable factory report attributes new usage to roles and leaves legacy usage unknown", t => {
  const f = fixture(t);
  const a = f.open();
  start(a);
  a.reserve("run", { id: "worker", tokens: 10, role: "worker", modelId: "local", attempt: { taskId: "a", attemptId: "attempt-a" } });
  a.settle("run", "worker", 12);
  a.reserve("run", { id: "legacy", tokens: 10 });
  a.settleEstimated("run", "legacy", 10);
  a.recordOutcome("run", 3, "Paused for review");
  f.close(a);
  const b = f.open();
  const report = b.report("run");
  assert.match(report, /worker \/ local: 12 charged/);
  assert.match(report, /unknown \/ unknown: 10 charged \(10 estimated\)/);
  assert.match(report, /Charged: 22/);
  assert.match(report, /Paused for review/);
  assert.match(report, /No successful final executable experiment recorded/);
  assert.match(report, /Worker attempts: 1/);
});
