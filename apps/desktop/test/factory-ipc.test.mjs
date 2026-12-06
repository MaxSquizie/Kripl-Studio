import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildSync } from "esbuild";

const compiled = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/main/factory-ipc.ts", import.meta.url))],
  alias: { "@kripl/factory-runtime": fileURLToPath(new URL("../../../packages/factory-runtime/src/index.ts", import.meta.url)) },
  bundle: true, platform: "node", format: "cjs", packages: "external", write: false
}).outputFiles[0].text;
const mod = { exports: {} };
new Function("require", "module", "exports", compiled)(createRequire(import.meta.url), mod, mod.exports);
const { FactoryDesktopService } = mod.exports;

test("desktop factory catalog only creates drafts for known projects and picker-issued documents", async t => {
  const root = await mkdtemp(join(tmpdir(), "kripl-factory-ipc-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", ...args], { cwd: source, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  await writeFile(join(source, "base.txt"), "base");
  git("add", ".");
  git("commit", "-m", "base");
  const document = join(root, "objective.md");
  await writeFile(document, "immutable objective");
  const service = await FactoryDesktopService.open({ storageRoot: join(root, "factory"), isKnownProject: path => path === source, pickDocuments: async () => [document] });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const baseRevision = await service.baseRevision(source);
  assert.equal(baseRevision, git("rev-parse", "HEAD"));
  const documents = await service.pick("requirement");
  const role = { reservationTokens: 50, timeoutMs: 10000 };
  const request = {
    name: "Run", repositoryPath: source, baseRevision, objective: "Implement", autonomy: "plan-first", documents,
    limits: { totalTokens: 1000 },
    models: [{ id: "local", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "local" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["director", "worker", "judge"], capabilities: ["tools"] }],
    resourceGroups: [{ id: "gpu", maxConcurrent: 1 }],
    coordinator: { approvedCheckIds: [], maxPlanRepairs: 1, roles: { director: role, worker: role, judge: role } }
  };
  await assert.rejects(service.create({ ...request, repositoryPath: root }), /known project/);
  await assert.rejects(service.create({ ...request, documents: [{ ...documents[0], id: "forged" }] }), /native file picker/);
  await assert.rejects(service.create({ ...request, coordinator: { ...request.coordinator, approvedCheckIds: ["arbitrary"] } }), /approval is not connected/);
  const view = await service.create(request);
  const id = view.run.snapshot.definition.id;
  assert.equal(service.list().length, 1);
  assert.deepEqual(service.get(id), view);
  assert.equal((await service.read(id, documents[0].id)).text, "immutable objective");
  await assert.rejects(service.create(request), /native file picker/);
  assert.equal(service.list().length, 1);
  assert.equal(git("rev-parse", "HEAD"), baseRevision);
  assert.equal(git("status", "--porcelain"), "");
});
