import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryRunCatalog, FactorySqliteStore, FactoryDocumentStore, parseFactoryCreateRequest, FACTORY_DOCUMENT_LIMIT } from "../dist/index.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "kripl-catalog-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", ...args], { cwd: source, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  await writeFile(join(source, "base.txt"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const store = new FactorySqliteStore(join(root, "factory.sqlite"));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const docRoot = join(root, "documents");
  const docs = new FactoryDocumentStore(docRoot);
  const storage = join(root, "workspaces");
  const catalog = new FactoryRunCatalog(store, storage, docs);
  const role = { reservationTokens: 50, timeoutMs: 10000 };
  const request = {
    name: "Run", repositoryPath: source, baseRevision: git("rev-parse", "HEAD"), objective: "Implement", autonomy: "plan-first", documents: [],
    limits: { totalTokens: 1000, perTaskTokens: 500 },
    models: [{ id: "local", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "local", apiKey: "must-not-persist" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["director", "worker", "judge"], capabilities: ["tools"] }],
    resourceGroups: [{ id: "gpu", maxConcurrent: 1 }],
    coordinator: { approvedCheckIds: [], maxPlanRepairs: 1, roles: { director: role, worker: role, judge: role } }
  };
  return { root, source, docRoot, docs, store, storage, catalog, request };
}

test("immutable document import verifies digest and enforces supported formats and limits", async t => {
  const f = await fixture(t);
  const file = join(f.root, "requirements.md");
  await writeFile(file, "Техническое задание");
  const doc = await f.docs.importText(file, "requirement");
  await writeFile(file, "Changed original");
  assert.equal((await f.docs.read(doc)).text, "Техническое задание");
  await writeFile(join(f.root, "large.txt"), Buffer.alloc(FACTORY_DOCUMENT_LIMIT + 1));
  await assert.rejects(f.docs.importText(join(f.root, "large.txt"), "reference"), /size limit/);
  await assert.rejects(f.docs.importText(join(f.root, "unknown.pdf"), "reference"), /UTF-8 text/);
  await writeFile(join(f.docRoot, doc.digest), "tampered");
  await assert.rejects(f.docs.read(doc), /digest/);
});

test("configuration validation strips credentials and refuses unsupported model assignments", async t => {
  const f = await fixture(t);
  const request = parseFactoryCreateRequest(f.request);
  assert.equal(JSON.stringify(request).includes("must-not-persist"), false);
  const unlimited = parseFactoryCreateRequest({ ...f.request, limits: { totalTokens: null }, models: [{ ...f.request.models[0], roles: ["director", "worker", "judge", "critic"] }], coordinator: { ...f.request.coordinator, roles: { ...f.request.coordinator.roles, critic: f.request.coordinator.roles.director } } });
  assert.equal(unlimited.limits.totalTokens, null);
  assert.equal(unlimited.coordinator.criticTokenBudget, undefined);
  assert.equal(parseFactoryCreateRequest({ ...f.request, models: [{ ...f.request.models[0], connection: { endpoint: "http://localhost:1234", modelId: "local" } }] }).models[0].connection.endpoint, "http://127.0.0.1:1234/v1");
  assert.throws(() => parseFactoryCreateRequest({ ...f.request, models: [{ ...f.request.models[0], roles: ["director"] }] }), /eligible model/);
  assert.throws(() => parseFactoryCreateRequest({ ...f.request, models: [{ ...f.request.models[0], connection: { endpoint: "http://example.org/v1", modelId: "x" } }] }), /not loopback/);
});

test("catalog keeps independent runs and document references, hides internal root and refuses interrupted reopen", async t => {
  const f = await fixture(t);
  const path = join(f.root, "spec.md");
  await writeFile(path, "Requirement");
  const document = await f.docs.importText(path, "requirement");
  const first = await f.catalog.create({ ...f.request, documents: [document] });
  const second = await f.catalog.create({ ...f.request, name: "Second" });
  const id = first.run.snapshot.definition.id;
  assert.notEqual(id, second.run.snapshot.definition.id);
  assert.equal(f.catalog.list().length, 2);
  assert.equal("workspaceRoot" in first.configuration, false);
  assert.equal(JSON.stringify(f.store.configuration(id)).includes("must-not-persist"), false);
  assert.equal((await f.catalog.readDocument(id, document.id)).text, "Requirement");
  await assert.rejects(f.catalog.readDocument(second.run.snapshot.definition.id, document.id), /Unknown factory document/);
  assert.equal(await (await f.catalog.openWorkspace(id)).resultRevision(), f.request.baseRevision);
  f.store.append(id, 0, { type: "run.started" });
  const reopened = new FactoryRunCatalog(f.store, f.storage, f.docs);
  assert.equal(reopened.get(id).recoveryRequired, true);
  await assert.rejects(reopened.openWorkspace(id), /explicit host recovery/);
  assert.equal(reopened.get(second.run.snapshot.definition.id).recoveryRequired, false);
});

test("delete removes only selected fabric and its private workspace, leaving other runs and source intact", async t => {
  const f = await fixture(t);
  const first = await f.catalog.create(f.request);
  const second = await f.catalog.create({ ...f.request, name: "Other" });
  const id = first.run.snapshot.definition.id;
  const other = second.run.snapshot.definition.id;
  const workspace = await f.catalog.openWorkspace(id);
  await assert.rejects(f.catalog.delete(id, 1), /Stale factory sequence/);
  assert.equal(f.catalog.list().length, 2);
  assert.equal(await f.catalog.delete(id, 0), undefined);
  assert.deepEqual(f.catalog.list().map(run => run.id), [other]);
  await assert.rejects(import("node:fs/promises").then(fs => fs.stat(workspace.root)), /ENOENT/);
  assert.equal(await (await f.catalog.openWorkspace(other)).resultRevision(), f.request.baseRevision);
  assert.equal(await FactoryGitWorkspaceForTest(f.source), f.request.baseRevision);
});
async function FactoryGitWorkspaceForTest(source) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
}
