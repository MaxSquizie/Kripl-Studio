import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildSync } from "esbuild";

const compiled = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/main/factory-ipc.ts", import.meta.url))],
  alias: {
    "@kripl/core": fileURLToPath(new URL("../../../packages/core/src/index.ts", import.meta.url)),
    "@kripl/factory-runtime": fileURLToPath(new URL("../../../packages/factory-runtime/src/index.ts", import.meta.url)),
    "@kripl/local-openai-provider": fileURLToPath(new URL("../../../packages/local-openai-provider/src/endpoint-policy.ts", import.meta.url))
  },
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
    coordinator: { approvedCheckIds: [], maxPlanRepairs: 1, stagedPlanning: false, roles: { director: role, worker: role, judge: role } }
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

test("desktop commands use the configured host, enforce sequence and hold unavailable proof", async t => {
  const root = await mkdtemp(join(tmpdir(), "kripl-factory-execution-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", ...args], { cwd: source, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  await writeFile(join(source, "base.txt"), "base");
  git("add", ".");
  git("commit", "-m", "base");
  const task = { id: "task", title: "Implement", instruction: "Create result.txt", dependencies: [], allowedPaths: ["result.txt"], criteria: [{ id: "proof", description: "Owner verifies", proof: { kind: "manual" } }], maxAttempts: 2 };
  const roles = [];
  let admissions = 0;
  let admitted = false;
  let quarantined = false;
  let requestedPause = false;
  let confirmedManually = false;
  let deleteConfirmed = false;
  const confirmationModes = [];
  const sleepModes = [];
  const service = await FactoryDesktopService.open({
    storageRoot: join(root, "factory"),
    isKnownProject: path => path === source,
    pickDocuments: async () => [],
    approveDelete: async name => { assert.equal(name, "Run"); return deleteConfirmed; },
    execution: {
      async probeModel(model) {
        assert.equal(admitted, true);
        assert.equal(model.connection.endpoint, "http://127.0.0.1:1234/v1");
        return true;
      },
      async withInference(operation, keepAwake) {
        sleepModes.push(keepAwake);
        assert.equal(admitted, false);
        admissions++;
        admitted = true;
        try { return await operation(); } finally { admitted = false; }
      },
      onUnconfirmedTermination() { quarantined = true; },
      createHost(_runId, autoConfirmRequests) {
        confirmationModes.push(autoConfirmRequests);
        return { async create(launch) {
          assert.equal(admitted, true);
          roles.push(launch.role);
          let listener = () => {};
          let workspace;
          let sent;
          let answer;
          return {
            id: launch.agentId,
            async start(options) { workspace = options.workspacePath; listener({ type: "agent.status", status: "ready" }); },
            async send(input) {
              sent = input.text;
              listener({ type: "agent.status", status: "running" });
              if (launch.role === "director") {
                answer = JSON.stringify({ tasks: [task] });
                listener({ type: "agent.interaction", request: { id: "owner-confirm", kind: "confirm", title: "Factory permission", message: "Read base.txt" } });
                await new Promise(resolve => setImmediate(resolve));
                const live = service.get(id).execution;
                assert.equal(live.interaction.id, "owner-confirm");
                assert.throws(() => service.respondInteraction(id, live.id, "stale", true), /No matching owner confirmation/);
                assert.equal(service.respondInteraction(id, live.id, "owner-confirm", true).execution.interaction, undefined);
                assert.throws(() => service.respondInteraction(id, live.id, "owner-confirm", true), /No matching owner confirmation/);
                return;
              } else if (launch.role === "judge") {
                assert.equal(await readFile(join(workspace, "result.txt"), "utf8"), "Implemented");
                answer = '{"verdict":"accept","findings":[]}';
              } else {
                assert.equal(launch.role, "worker");
                assert.match(launch.systemInstruction, /SPECIALIZED-IPC/);
                const live = service.get(id).execution;
                assert.equal(live.kind, "run");
                assert.equal(live.activity.role, "worker");
                assert.equal(live.activity.phase, "running");
                assert.throws(() => service.requestControl(id, "wrong", "pause"), /No matching/);
                assert.equal(service.requestControl(id, live.id, "pause").execution.control, "pause");
                requestedPause = true;
                await writeFile(join(workspace, "result.txt"), "Implemented");
                answer = "Done";
              }
              listener({ type: "agent.usage", totalTokens: 10 });
              listener({ type: "agent.status", status: "ready" });
            },
            async respondToInteraction(response) {
              assert.deepEqual(response, { id: "owner-confirm", confirmed: true });
              confirmedManually = true;
              listener({ type: "agent.usage", totalTokens: 10 });
              listener({ type: "agent.status", status: "ready" });
            },
            async getSessionSnapshot() { return { sessionId: launch.agentId, messageCount: sent ? 2 : 0, messages: sent ? [{ role: "user", text: sent }, { role: "assistant", text: answer }] : [] }; },
            async dispose() {},
            subscribe(fn) { listener = fn; return () => { listener = () => {}; }; }
          };
        } };
      }
    }
  });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const role = { reservationTokens: 100, timeoutMs: 10000 };
  const created = await service.create({
    name: "Run", repositoryPath: source, baseRevision: git("rev-parse", "HEAD"), objective: "Implement", autonomy: "plan-first", documents: [],
    limits: { totalTokens: 1000 },
    models: [{ id: "local", connection: { endpoint: "http://localhost:1234", modelId: "local" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["director", "worker", "judge"], capabilities: ["tools"] }],
    resourceGroups: [{ id: "gpu", maxConcurrent: 1 }],
    coordinator: { approvedCheckIds: [], maxPlanRepairs: 1, stagedPlanning: false, roles: { director: role, worker: role, judge: role } }
  });
  const id = created.run.snapshot.definition.id;
  const command = (kind, extra = {}) => service.command(id, { kind, expectedSequence: service.get(id).run.snapshot.sequence, ...extra });
  await assert.rejects(command("plan", { expectedSequence: 99 }), /Stale factory sequence/);
  assert.equal(created.run.snapshot.autoConfirmRequests, undefined);
  assert.throws(() => command("auto-confirm", { enabled: "yes" }), /Invalid confirmation policy/);
  const planned = await command("plan");
  assert.equal(confirmedManually, true);
  assert.equal(planned.view.run.snapshot.phase, "draft");
  assert.equal(planned.view.run.snapshot.tasks.length, 1);
  const named = await command("save-worker", { worker: { name: "Specialist", assignment: "manual", modelId: "local", additionalInstructions: "SPECIALIZED-IPC" } });
  const worker = named.view.workers.find(item => item.name === "Specialist");
  assert.ok(worker);
  await assert.rejects(command("save-worker", { worker: { name: "Invalid", assignment: "manual", modelId: "unknown" } }), /eligible for worker/);
  await command("assign-worker", { taskId: "task", workerId: worker.id });
  assert.equal((await command("approve")).view.run.snapshot.phase, "running");
  assert.equal((await command("pause")).view.run.snapshot.phase, "paused");
  assert.equal((await command("resume")).view.run.snapshot.phase, "running");
  const auto = await command("auto-confirm", { enabled: true });
  assert.equal(auto.view.run.snapshot.autoConfirmRequests, true);
  const executed = await command("run");
  assert.equal(requestedPause, true);
  assert.equal(executed.view.run.snapshot.phase, "paused");
  assert.equal(service.get(id).execution, undefined);
  assert.equal(executed.view.run.snapshot.tasks[0].status, "held");
  assert.equal(executed.view.run.budget.spent, 20);
  const updated = await command("update-budget", { budget: { limits: { totalTokens: 2000 }, criticTokenBudget: null } });
  assert.equal(updated.view.run.budget.spent, 20);
  assert.equal(updated.view.run.budget.limit, 2000);
  assert.deepEqual(updated.view.run.snapshot.tasks, executed.view.run.snapshot.tasks);
  const unlimited = await command("update-budget", { budget: { limits: { totalTokens: null }, criticTokenBudget: null } });
  assert.equal(unlimited.view.run.budget.remaining, null);
  assert.equal(unlimited.view.run.budget.spent, 20);
  const changes = await service.listChanges(id);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].path, "result.txt");
  assert.equal(changes[0].workerId, worker.id);
  assert.match(await service.fileDiff(id, changes[0].attemptId, "result.txt"), /\+Implemented/);
  await assert.rejects(service.fileDiff(id, changes[0].attemptId, "base.txt"), /not part of candidate/);
  await assert.rejects(service.fileDiff(id, "unknown", "result.txt"), /Unknown submitted attempt/);
  assert.deepEqual(roles, ["director", "worker"]);
  assert.equal(admissions, 2);
  assert.deepEqual(sleepModes, [false, true]);
  assert.deepEqual(confirmationModes.filter(Boolean), [true]);
  assert.equal(service.get(id).run.snapshot.autoConfirmRequests, true);
  assert.equal((await command("auto-confirm", { enabled: false })).view.run.snapshot.autoConfirmRequests, false);
  assert.equal(quarantined, false);
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(readFile(join(source, "result.txt")), /ENOENT/);
  const stopped = await command("stop");
  assert.equal(stopped.view.run.snapshot.phase, "stopped");
  const resumed = await command("resume");
  assert.equal(resumed.view.run.snapshot.phase, "running");
  assert.deepEqual(resumed.view.run.snapshot.tasks, stopped.view.run.snapshot.tasks);
  assert.deepEqual(resumed.view.run.budget, stopped.view.run.budget);
  const candidate = resumed.view.run.snapshot.tasks[0];
  await assert.rejects(command("approve-candidate", { taskId: "task", attemptId: candidate.attemptId, revision: created.run.snapshot.definition.baseRevision }), /Stale or unavailable/);
  await command("approve-candidate", { taskId: "task", attemptId: candidate.attemptId, revision: candidate.candidateRevision });
  const completed = await command("run");
  assert.equal(completed.view.run.snapshot.phase, "completed");
  assert.equal(completed.view.run.snapshot.tasks[0].attempts, 1);
  assert.deepEqual(roles, ["director", "worker", "judge"]);
  assert.equal((await command("delete")).reason, "Deletion cancelled");
  assert.equal(service.list().length, 1);
  deleteConfirmed = true;
  assert.equal((await command("delete")).deleted, true);
  assert.equal(service.list().length, 0);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(await readFile(join(source, "base.txt"), "utf8"), "base");
});

test("owner-approved check enables autonomous integration without auto-accepting missing proof", async t => {
  const root = await mkdtemp(join(tmpdir(), "kripl-unattended-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", ...args], { cwd: source, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  await writeFile(join(source, "base.txt"), "base");
  git("add", ".");
  git("commit", "-m", "base");
  const calls = [];
  let approved = false;
  let policyAllowed = true;
  let checkId;
  let service;
  const check = { description: "Verify result content", executable: process.execPath, args: ["-e", "if(require('node:fs').readFileSync('result.txt','utf8')!=='ok')process.exit(2)"], timeoutMs: 10000 };
  service = await FactoryDesktopService.open({
    storageRoot: join(root, "factory"),
    isKnownProject: path => path === source,
    pickDocuments: async () => [],
    pickCheckExecutable: async () => process.execPath,
    approveCheck: async (value, path) => { assert.deepEqual(value, check); assert.equal(path, source); return approved; },
    execution: {
      checkExecutionAllowed: () => policyAllowed,
      probeModel: async () => true,
      async withInference(operation, keepAwake) { assert.equal(keepAwake, true); return operation(); },
      onUnconfirmedTermination() { assert.fail("Unexpected unconfirmed termination"); },
      createHost(_id, autoConfirm) {
        return { async create(launch) {
          assert.equal(autoConfirm, true);
          calls.push(launch.role);
          let listener = () => {};
          let workspace;
          let prompt;
          let answer;
          return {
            id: launch.agentId,
            async start(options) { workspace = options.workspacePath; listener({ type: "agent.status", status: "ready" }); },
            async send(input) {
              prompt = input.text;
              listener({ type: "agent.status", status: "running" });
              if (launch.role === "director") {
                assert.match(prompt, /Verify result content/);
                answer = JSON.stringify({ tasks: [{ id: "task", title: "Implement", instruction: "Create result.txt", dependencies: [], allowedPaths: ["result.txt"], criteria: [{ id: "proof", description: "Result is ok", proof: { kind: "check", checkId } }], maxAttempts: 1 }] });
              } else if (launch.role === "worker") {
                await writeFile(join(workspace, "result.txt"), "ok");
                answer = "Done";
              } else answer = '{"verdict":"accept","findings":[]}';
              listener({ type: "agent.usage", totalTokens: 10 });
              listener({ type: "agent.status", status: "ready" });
            },
            async getSessionSnapshot() { return { sessionId: launch.agentId, messageCount: prompt ? 2 : 0, messages: prompt ? [{ role: "user", text: prompt }, { role: "assistant", text: answer }] : [] }; },
            async dispose() {},
            subscribe(fn) { listener = fn; return () => { listener = () => {}; }; }
          };
        } };
      }
    }
  });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const role = { reservationTokens: 100, timeoutMs: 10000 };
  const created = await service.create({
    name: "Night", repositoryPath: source, baseRevision: git("rev-parse", "HEAD"), objective: "Implement", autonomy: "autonomous", documents: [],
    limits: { totalTokens: 1000 },
    models: [{ id: "local", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "local" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["director", "worker", "judge"], capabilities: ["tools"] }],
    resourceGroups: [{ id: "gpu", maxConcurrent: 1 }],
    coordinator: { approvedCheckIds: [], maxPlanRepairs: 1, stagedPlanning: false, roles: { director: role, worker: role, judge: role } }
  });
  const id = created.run.snapshot.definition.id;
  const command = (kind, extra = {}) => service.command(id, { kind, expectedSequence: service.get(id).run.snapshot.sequence, ...extra });
  await assert.rejects(command("approve-check", { check }), /native picker/);
  assert.equal(await service.pickCheckExecutable(), process.execPath);
  assert.equal((await command("approve-check", { check })).reason, "Check approval cancelled");
  assert.equal(service.get(id).run.snapshot.checks, undefined);
  approved = true;
  const result = await command("approve-check", { check });
  checkId = result.view.run.snapshot.checks[0].id;
  await command("auto-confirm", { enabled: true });
  policyAllowed = false;
  assert.match((await command("run")).reason, /disabled by owner policy/);
  assert.deepEqual(calls, []);
  policyAllowed = true;
  const completed = await command("run");
  assert.equal(completed.view.run.snapshot.phase, "completed");
  assert.equal(completed.view.run.snapshot.tasks[0].status, "integrated");
  assert.deepEqual(calls, ["director", "worker", "judge", "judge"]);
  await assert.rejects(command("remove-check", { checkId }), /terminal/);
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(readFile(join(source, "result.txt")), /ENOENT/);
});
