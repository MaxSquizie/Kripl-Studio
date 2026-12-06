import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactorySqliteStore } from "../dist/index.js";

const definition = { id: "run", name: "Run", repositoryPath: "C:/project", baseRevision: "a".repeat(40), objective: "Implement", autonomy: "plan-first", documents: [] };
const role = { reservationTokens: 100, timeoutMs: 10000 };
const configuration = { workspaceRoot: "C:/factory/factory-example", models: [{ id: "m", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "m" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["worker", "director", "judge"], capabilities: ["tools"] }], resourceGroups: [{ id: "gpu", maxConcurrent: 1 }], coordinator: { approvedCheckIds: [], maxPlanRepairs: 1, roles: { director: role, worker: role, judge: role } } };

test("configuration is committed with run and survives reopen", t => {
  const dir = mkdtempSync(join(tmpdir(), "kripl-config-"));
  const path = join(dir, "run.sqlite");
  let store = new FactorySqliteStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.create(definition, { totalTokens: 1000 }, configuration);
  assert.deepEqual(store.configuration("run"), configuration);
  assert.throws(() => store.create(definition, { totalTokens: 1000 }, { ...configuration, workspaceRoot: "other" }));
  store.close();
  store = new FactorySqliteStore(path);
  assert.deepEqual(store.configuration("run"), configuration);
  assert.deepEqual(store.listIds(), ["run"]);
});

test("v2 database migrates and leaves old runs without invented configuration", t => {
  const dir = mkdtempSync(join(tmpdir(), "kripl-config-"));
  const path = join(dir, "run.sqlite");
  let store = new FactorySqliteStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.create(definition, { totalTokens: 1000 });
  store.close();
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE factory_run_configurations; PRAGMA user_version = 2;");
  raw.close();
  store = new FactorySqliteStore(path);
  assert.equal(store.configuration("run"), null);
  assert.equal(store.get("run").snapshot.sequence, 0);
});
