import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { deflateRawSync } from "node:zlib";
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


function docx(text, corrupt = false) {
  const name = Buffer.from("word/document.xml");
  const xml = Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>');
  let crc = 0xffffffff;
  for (const byte of xml) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  if (corrupt) crc = (crc ^ 1) >>> 0;
  const compressed = deflateRawSync(xml);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(xml.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(xml.length, 24); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(local.length + name.length + compressed.length, 16);
  return Buffer.concat([local, name, compressed, central, name, end]);
}

test("compressed DOCX requirements reach the same immutable document context, corrupt and oversized input is rejected", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const path = join(f.root, "requirements.docx");
  await writeFile(path, docx("Требование &amp; проверка"));
  const document = await f.docs.importText(path, "requirement");
  const view = await f.catalog.create({ ...f.request, documents: [document] });
  assert.equal((await f.catalog.readDocument(view.run.snapshot.definition.id, document.id)).text, "Требование & проверка");
  await writeFile(path, docx("bad", true));
  await assert.rejects(f.docs.importText(path, "reference"), /CRC mismatch/);
  await writeFile(path, docx("x".repeat(2 * 1024 * 1024)));
  await assert.rejects(f.docs.importText(path, "reference"), /size limit/);
});


test("owner recovery resumes an interrupted fabric and estimates open usage without replacing its plan", async t => {
  const f = await fixture(t);
  const created = await f.catalog.create(f.request);
  const id = created.run.snapshot.definition.id;
  f.store.append(id, created.run.snapshot.sequence, { type: "run.started" });
  f.store.reserve(id, { id: "interrupted-director", tokens: 50 });
  const before = f.store.get(id);
  const reopened = new FactoryRunCatalog(f.store, f.storage, f.docs);
  assert.equal(reopened.get(id).recoveryRequired, true);
  await assert.rejects(reopened.recover(id, before.snapshot.sequence - 1), /Stale factory sequence/);
  const after = await reopened.recover(id, before.snapshot.sequence);
  assert.equal(after.recoveryRequired, false);
  assert.equal(after.run.snapshot.phase, "paused");
  assert.deepEqual(after.run.snapshot.tasks, before.snapshot.tasks);
  assert.equal(after.run.budget.reserved, 0);
  assert.equal(after.run.budget.estimated, 50);
  assert.equal(after.run.budget.spent, 50);
  assert.equal(await (await reopened.openWorkspace(id)).resultRevision(), f.request.baseRevision);
});
