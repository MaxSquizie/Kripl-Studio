import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryCoordinator, FactoryAgentTurnExecutor, FactorySqliteStore, FactoryGitWorkspace, FactoryGateRunner, FactoryModelPool, FactoryDocumentStore } from "../dist/index.js";

const plan = { tasks: [
  { id: "a", title: "First", instruction: "Create first file", dependencies: [], allowedPaths: ["a.txt"], criteria: [{ id: "c", description: "File content", proof: { kind: "check", checkId: "a" } }], maxAttempts: 2 },
  { id: "b", title: "Second", instruction: "Create second file", dependencies: ["a"], allowedPaths: ["b.txt"], criteria: [{ id: "c", description: "File content", proof: { kind: "check", checkId: "b" } }], maxAttempts: 2 }
] };

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "kripl-flow-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", ...args], { cwd: source, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  await writeFile(join(source, "base.txt"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const workspace = await FactoryGitWorkspace.create(source, join(root, "store"), base);
  const store = new FactorySqliteStore(join(root, "factory.sqlite"));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const documents = new FactoryDocumentStore(join(root, "docs"));
  const docPath = join(root, "requirement.md");
  let attached = [];
  if (options.document) {
    await writeFile(docPath, "Preserve the unique invariant ZETA-127.");
    attached = [await documents.importText(docPath, "requirement")];
    await writeFile(docPath, "Changed original");
  }
  const definition = { id: "run", name: "Run", repositoryPath: source, baseRevision: base, objective: "Create two files", autonomy: options.autonomy ?? "plan-first", documents: attached };
  const localModel = { id: "local", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "local" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["director", "worker", "judge"], capabilities: ["tools"] };
  const unlimitedRole = { reservationTokens: 50, timeoutMs: 10000 };
  if (options.unlimited) store.create(definition, { totalTokens: null }, { workspaceRoot: workspace.root, models: [localModel], resourceGroups: [{ id: "gpu", maxConcurrent: 1 }], coordinator: { approvedCheckIds: ["a", "b"], maxPlanRepairs: 1, roles: { director: unlimitedRole, worker: unlimitedRole, judge: unlimitedRole } } });
  else store.create(definition, { totalTokens: options.totalTokens ?? 1000, perTaskTokens: options.perTaskTokens ?? 500 });
  if (options.recover) {
    store.append("run", 0, { type: "run.auto-confirm", enabled: true });
    store.append("run", 1, { type: "run.autonomous-acceptance", enabled: true });
  }
  if (options.critic) store.append("run", store.get("run").snapshot.sequence, { type: "run.critic-enabled" });
  const checks = ["a", "b", ...(options.critic ? ["c"] : []), ...(options.decompose ? ["part", "tail"] : [])].map(id => ({
    id, executable: process.execPath, timeoutMs: 10000,
    args: ["-e", "if(require('node:fs').readFileSync('" + id + ".txt','utf8')!=='" + id + "\\n')process.exit(2)"]
  }));
  if (options.critic && !options.mandatoryFinal) {
    const probe = { id: "hostile-input", description: "Test boundary input", executable: process.execPath, args: ["-e", "const fs=require('node:fs');const input=fs.readFileSync(0,'utf8');if(input==='bad-input'&&!fs.existsSync('c.txt')){console.error('unhandled input');process.exit(3)}"], timeoutMs: 10000, criticOnly: true, acceptsCriticInput: true };
    checks.push(probe);
    store.append("run", store.get("run").snapshot.sequence, { type: "check.approved", check: probe });
  }
  if (options.mandatoryFinal) {
    const check = { id: "final-build", description: "Full product verification", executable: process.execPath, args: ["-e", "if(!require('node:fs').existsSync('c.txt'))process.exit(3)"], timeoutMs: 10000, criticOnly: true, requiredAtCompletion: true };
    checks.push(check);
    store.append("run", store.get("run").snapshot.sequence, { type: "check.approved", check });
  }
  const gate = new FactoryGateRunner(checks);
  const slots = options.slots ?? 1;
  const models = new FactoryModelPool([{ id: "local", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "local" }, resourceGroup: "gpu", maxConcurrent: slots, roles: ["director", "worker", "judge", ...(options.critic ? ["critic"] : [])], capabilities: ["tools"] }], [{ id: "gpu", maxConcurrent: slots }]);
  models.setAvailable("local", true);
  const launches = [];
  let directorCalls = 0;
  let invalidRecoveries = 0;
  const directorPrompts = [];
  let judgeCalls = 0;
  const judgePrompts = [];
  let activeWorkers = 0;
  let peakWorkers = 0;
  let releaseWorkers;
  const workersReady = new Promise(resolve => { releaseWorkers = resolve; });
  const host = { async create(launch) {
    launches.push(launch);
    let listener = () => {};
    let path;
    let message;
    let response;
    let resolveInteraction;
    const emit = event => listener(event);
    return {
      id: launch.agentId,
      async start(options) { path = options.workspacePath; emit({ type: "agent.status", status: "ready" }); },
      async send(input) {
        message = input.text;
        if (options.document) assert.ok(message.includes("Preserve the unique invariant ZETA-127.") && !message.includes("Changed original"));
        emit({ type: "agent.status", status: "running" });
        if (launch.role === "director") {
          directorCalls++;
          directorPrompts.push(message);
          if (options.planDisposition && message.includes("Resolve material Critic findings") && message.includes('"stage":"plan"')) {
            response = JSON.stringify({ disposition: "The planned workflow covers the risk; final experiments will verify the remaining uncertainty." });
          } else if (options.critic && message.includes("Resolve material Critic findings")) {
            response = JSON.stringify({ tasks: [{ id: "c", title: "Handle boundary input", instruction: "Create c.txt for boundary handling", dependencies: ["a", "b"], allowedPaths: ["c.txt"], criteria: [{ id: "c", description: "Boundary handling", proof: { kind: "check", checkId: "c" } }], maxAttempts: 2 }] });
          } else if (options.decompose && message.includes("Recover this exhausted task")) {
            if (invalidRecoveries < (options.invalidRecoveries ?? 0)) {
              invalidRecoveries++;
              if (invalidRecoveries % 2 === 0) {
                assert.equal(launch.access, "no-tools");
                assert.match(message, /Rejected recovery response/);
                assert.ok(message.includes(options.repeatInvalid ? "malformed-same" : "malformed-" + (invalidRecoveries - 1)));
              }
              response = options.repeatInvalid ? "malformed-same" : "malformed-" + invalidRecoveries;
            } else if (message.includes("That shortcut is allowed only once") && !options.perTaskTokens) response = JSON.stringify({ instruction: "Try a narrower implementation of the second file" });
            else response = JSON.stringify({
              replacement: { taskId: "b", completionTaskId: "b-accept", reason: "Split the repeatedly failing implementation into preparation and completion" },
              tasks: [
                { id: "b-part", title: "Prepare second file", instruction: "Create a validated intermediate artifact", dependencies: [], allowedPaths: ["part.txt"], criteria: [{ id: "part", description: "Intermediate artifact", proof: { kind: "check", checkId: "part" } }], maxAttempts: 2 },
                { ...plan.tasks[1], id: "b-accept", instruction: "Use the intermediate artifact to finish the second file", dependencies: [] }
              ]
            });
          } else if (options.recoverExhausted && message.includes("Recover this exhausted task")) {
            response = JSON.stringify({ instruction: "Create the file using the exact expected bytes" });
          } else if (options.staged && directorCalls === 1) {
            assert.match(message, /Discovery stage only/);
            response = "Repository discovery: a.txt and b.txt; second task depends on first.";
          } else if (options.invalidAllPlans || (options.invalidFirstPlan && directorCalls === 1)) {
            response = JSON.stringify({ tasks: [{ ...plan.tasks[0], criteria: [{ id: "c", description: "File content", proof: { kind: "check", checkId: "not-approved" } }] }] });
          } else if (options.revision && directorCalls > 1) {
            assert.match(message, /Revise the existing plan/);
            assert.match(message, /Use a more precise instruction/);
            response = JSON.stringify({ tasks: [{ ...plan.tasks[1], instruction: "Create second file precisely" }] });
          } else if (options.manual) response = JSON.stringify({ tasks: plan.tasks.map(task => ({ ...task, criteria: [{ id: "manual", description: "Inspect actual file", proof: { kind: "manual" } }] })) });
          else if (options.decompose) response = JSON.stringify({ tasks: [...plan.tasks, { id: "tail", title: "Downstream", instruction: "Consume the second file", dependencies: ["b"], allowedPaths: ["tail.txt"], criteria: [{ id: "tail", description: "Downstream file", proof: { kind: "check", checkId: "tail" } }], maxAttempts: 2 }] });
          else response = JSON.stringify(options.independent ? { tasks: plan.tasks.map(task => ({ ...task, dependencies: [], ...(options.overlap ? { allowedPaths: ["a.txt", "b.txt"] } : {}) })) } : plan);
        } else if (launch.role === "worker") {
          const data = JSON.parse(message.slice(message.indexOf("\n") + 1));
          const id = data.task.id;
          if (options.interaction) {
            for (const kind of ["confirm", "select"]) {
              const answered = new Promise(resolve => { resolveInteraction = resolve; });
              emit({ type: "agent.interaction", request: { id: kind, kind, title: "Test interaction" } });
              const decision = await answered;
              assert.deepEqual(decision, kind === "confirm" ? { id: kind, confirmed: false } : { id: kind, cancelled: true });
            }
          }
          if (id === "b" && !options.independent) assert.equal(await readFile(join(path, "a.txt"), "utf8"), "a\n");
          if (id === "b-accept") assert.equal(await readFile(join(path, "part.txt"), "utf8"), "part\n");
          if (id === "tail") assert.equal(await readFile(join(path, "b.txt"), "utf8"), "b\n");
          if (options.rejectFirst && launches.filter(item => item.role === "worker").length === 2) assert.match(data.feedback, /Improve implementation/);
          activeWorkers++;
          peakWorkers = Math.max(peakWorkers, activeWorkers);
          try {
            if (options.requireOverlap) {
              if (activeWorkers === 2) releaseWorkers();
              let timer;
              try {
                await Promise.race([workersReady, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Workers did not overlap")), 5000); })]);
              } finally { clearTimeout(timer); }
            }
            const file = id === "b-accept" ? "b" : id === "b-part" ? "part" : id;
            await writeFile(join(path, file + ".txt"), (options.badWorker || (options.decompose && id === "b") || (options.recoverExhausted && launches.filter(item => item.role === "worker").length <= 2)) ? "incorrect\n" : file + "\n");
          } finally { activeWorkers--; }
          response = "Implemented " + id;
        } else if (launch.role === "critic") {
          assert.equal(launch.access, message.includes("Critic audit format repair") || (options.staged && message.includes("Critic plan audit")) ? "no-tools" : "read-only");
          if (options.planFormatFailure && (message.includes("Critic plan audit") || message.includes("Critic audit format repair"))) response = "invalid JSON";
          else if (options.planBlocking && message.includes("Critic plan audit")) response = JSON.stringify({ findings: [{ severity: "blocking", evidenceKind: "inspection", title: "Missing integration", evidence: "Plan omits boundary handling", reproduction: "Compare plan with workflow", impact: "Boundary input may fail" }], limitations: [] });
          else if (message.includes("Critic experiment design")) response = JSON.stringify({ probes: (await readFile(join(path, "c.txt"), "utf8").catch(() => null)) ? [] : [{ checkId: "hostile-input", scenario: "Unexpected input must be handled", expectedExitCode: 0, input: "bad-input" }] });
          else response = JSON.stringify({ findings: [], limitations: [] });
        } else {
          assert.equal(activeWorkers, 0);
          judgeCalls++;
          judgePrompts.push(message);
          if (options.critic && message.includes("Final product acceptance")) response = JSON.stringify({ verdict: "accept", findings: [], semanticProofs: [{ criterionId: "objective", rationale: "All files and boundary input checked" }] });
          else if (options.semantic) {
            const valid = { verdict: "accept", findings: [], semanticProofs: [{ criterionId: "manual", rationale: "Observed actual file content" }] };
            if (options.invalidJudge && judgeCalls <= 2) response = JSON.stringify({ ...valid, semanticProofs: [] });
            else if (options.invalidJudgeFormat && judgeCalls === 1) response = JSON.stringify({ ...valid, extra: true });
            else if (options.semanticReject) response = JSON.stringify({ verdict: "reject", findings: ["Implementation incomplete"] });
            else response = JSON.stringify(valid);
          } else response = JSON.stringify(options.rejectFirst && judgeCalls === 1 ? { verdict: "reject", findings: ["Improve implementation"] } : { verdict: "accept", findings: [] });
        }
        emit({ type: "agent.usage", ...(options.unknownWorkerUsage && launch.role === "worker" ? {} : { totalTokens: options.decompose && options.perTaskTokens && launch.role === "worker" && message.includes('"id":"b"') ? 35 : 10 }) });
        emit({ type: "agent.status", status: "ready" });
      },
      async getSessionSnapshot() { return { sessionId: launch.agentId, messageCount: message ? 2 : 0, messages: message ? [{ role: "user", text: message }, { role: "assistant", text: response }] : [] }; },
      async respondToInteraction(response) { resolveInteraction?.(response); },
      async dispose() {},
      subscribe(fn) { listener = fn; return () => { listener = () => {}; }; }
    };
  }};
  const turns = new FactoryAgentTurnExecutor(host, undefined, undefined, options.recover === true);
  const config = { reservationTokens: 50, timeoutMs: 10000 };
  const coordinator = new FactoryCoordinator("run", store, workspace, gate, models, turns, { approvedCheckIds: ["a", "b", ...(options.critic ? ["c"] : []), ...(options.decompose ? ["part", "tail"] : [])], maxPlanRepairs: 1, maxParallelWorkers: slots, stagedPlanning: options.staged === true, roles: { director: config, worker: config, judge: config, ...(options.critic ? { critic: config } : {}) } }, options.noDocumentStore ? undefined : documents);
  return { store, workspace, coordinator, launches, directorPrompts, judgePrompts, git, base, peak: () => peakWorkers };
}

test("complete plan-first factory uses real Git, SQLite and gate checks with independent runtime sessions", async t => {
  const f = await fixture(t, { invalidFirstPlan: true });
  assert.equal((await f.coordinator.proposePlan()).kind, "progress");
  assert.equal(f.store.get("run").snapshot.phase, "draft");
  await assert.rejects(f.coordinator.start(), /Owner approval/);
  await f.coordinator.start(true);
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed");
  assert.deepEqual(result.snapshot.snapshot.tasks.map(task => task.status), ["integrated", "integrated"]);
  assert.equal(result.snapshot.budget.spent, 80);
  assert.equal(result.snapshot.budget.reserved, 0);
  assert.equal(f.launches.filter(item => item.role === "judge").length, 4);
  assert.ok(f.launches.filter(item => item.role === "judge").every(item => item.access === "read-only"));
  assert.deepEqual(f.launches.filter(item => item.role === "director").map(item => item.access), ["read-only", "no-tools"]);
  assert.match(f.directorPrompts[1], /tasks\[0\]: criteria\[0\]: Unknown approved check ID: not-approved/);
  assert.match(f.directorPrompts[1], /Rejected output/);
  assert.match(f.directorPrompts[1], /Create first file/);
  assert.equal(result.snapshot.snapshot.lastPlanDiagnostic, undefined);
  assert.equal(f.store.pendingIntegration("run"), null);
  const inspection = await f.workspace.createInspection(await f.workspace.resultRevision());
  assert.equal(await readFile(join(inspection.path, "a.txt"), "utf8"), "a\n");
  assert.equal(await readFile(join(inspection.path, "b.txt"), "utf8"), "b\n");
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("rejected candidate is retried within limit with feedback", async t => {
  const f = await fixture(t, { rejectFirst: true, autonomy: "autonomous" });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed");
  assert.equal(result.snapshot.snapshot.tasks[0].attempts, 2);
});

test("failed gate blocks integration and dependent work", async t => {
  const f = await fixture(t, { badWorker: true, autonomy: "autonomous" });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "blocked");
  assert.equal(result.snapshot.snapshot.tasks[0].status, "held");
  assert.equal(result.snapshot.snapshot.tasks[1].status, "queued");
  assert.equal(await f.workspace.resultRevision(), f.base);
  assert.equal(f.launches.filter(item => item.role === "judge").length, 0);
});

test("unknown worker usage blocks subsequent agents and retains reservation", async t => {
  const f = await fixture(t, { unknownWorkerUsage: true, autonomy: "autonomous" });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.step();
  assert.equal(result.kind, "blocked");
  assert.equal(result.snapshot.budget.uncertain, 1);
  assert.equal(result.snapshot.snapshot.tasks[0].status, "held");
  assert.equal((await f.coordinator.step()).kind, "blocked");
  assert.equal(f.launches.length, 2);
});

test("strict plan bypasses autonomous decomposition", async t => {
  const f = await fixture(t, { autonomy: "strict-plan" });
  await assert.rejects(f.coordinator.proposePlan(), /owner-supplied/);
  await f.coordinator.submitOwnerPlan(JSON.stringify(plan));
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
  assert.ok(f.launches.every(launch => launch.role !== "director"));
});

test("immutable requirements reach Director, Worker and Judge", async t => {
  const f = await fixture(t, { document: true });
  assert.equal((await f.coordinator.proposePlan()).kind, "progress");
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
});

test("missing document store blocks before any agent launch", async t => {
  const f = await fixture(t, { document: true, noDocumentStore: true });
  const result = await f.coordinator.proposePlan();
  assert.equal(result.kind, "blocked");
  assert.match(result.reason, /documents are not connected/);
  assert.equal(f.launches.length, 0);
});

test("assigned custom worker receives its instructions, identity and stable attribution", async t => {
  const f = await fixture(t);
  await f.coordinator.proposePlan();
  const append = event => f.store.append("run", f.store.get("run").snapshot.sequence, event);
  append({ type: "worker.saved", worker: { id: "specialist", name: "Specialist", assignment: "manual", additionalInstructions: "SPECIALIZED-123" } });
  append({ type: "task.assigned", taskId: "a", workerId: "specialist" });
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
  const workers = f.launches.filter(item => item.role === "worker");
  assert.deepEqual(workers.map(item => item.agentId), ["specialist", "worker-default"]);
  assert.match(workers[0].systemInstruction, /SPECIALIZED-123/);
  assert.doesNotMatch(workers[1].systemInstruction, /SPECIALIZED-123/);
  assert.equal(f.store.submittedCandidates("run")[0].workerId, "specialist");
});

test("automatic workers rotate while manual workers are excluded", async t => {
  const f = await fixture(t);
  await f.coordinator.proposePlan();
  const append = event => f.store.append("run", f.store.get("run").snapshot.sequence, event);
  append({ type: "worker.saved", worker: { id: "auto", name: "Automatic", assignment: "automatic" } });
  append({ type: "worker.saved", worker: { id: "manual", name: "Manual", assignment: "manual" } });
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
  assert.deepEqual(f.launches.filter(item => item.role === "worker").map(item => item.agentId), ["worker-default", "auto"]);
});

test("worker assignment is preserved across retry and replay", async t => {
  const f = await fixture(t, { rejectFirst: true });
  await f.coordinator.proposePlan();
  const append = event => f.store.append("run", f.store.get("run").snapshot.sequence, event);
  append({ type: "worker.saved", worker: { id: "manual", name: "Manual", assignment: "manual" } });
  assert.throws(() => append({ type: "worker.saved", worker: { id: "duplicate", name: "manual", assignment: "automatic" } }), /Duplicate worker name/);
  assert.throws(() => append({ type: "task.assigned", taskId: "a", workerId: "missing" }), /Unknown worker/);
  append({ type: "task.assigned", taskId: "a", workerId: "manual" });
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
  assert.deepEqual(f.launches.filter(item => item.role === "worker").map(item => item.agentId), ["manual", "manual", "worker-default"]);
  const reopened = new FactorySqliteStore(join(f.workspace.root, "..", "..", "factory.sqlite"));
  try {
    assert.equal(reopened.get("run").snapshot.tasks[0].assignedWorkerId, "manual");
    assert.equal(reopened.get("run").snapshot.workers[0].name, "Manual");
  } finally { reopened.close(); }
});

test("continuous coordinator stops at a task boundary without dispatching dependent tasks", async t => {
  const f = await fixture(t);
  await f.coordinator.proposePlan();
  await f.coordinator.start(true);
  const stopped = await f.coordinator.runUntilBlocked(100, () => f.store.get("run").snapshot.tasks[0].status === "integrated");
  assert.equal(stopped.kind, "blocked");
  assert.deepEqual(stopped.snapshot.snapshot.tasks.map(task => task.status), ["integrated", "queued"]);
  assert.equal(f.launches.filter(item => item.role === "worker").length, 1);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
});

async function secondWorker(f) {
  f.store.append("run", f.store.get("run").snapshot.sequence, { type: "worker.saved", worker: { id: "second", name: "Second worker", assignment: "automatic" } });
}

test("independent workers really overlap, then both revisions are verified and integrated in order", async t => {
  const f = await fixture(t, { independent: true, slots: 2, requireOverlap: true });
  await f.coordinator.proposePlan();
  await secondWorker(f);
  await f.coordinator.start(true);
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed");
  assert.equal(f.peak(), 2);
  assert.deepEqual(result.snapshot.snapshot.tasks.map(task => task.status), ["integrated", "integrated"]);
  assert.deepEqual(f.launches.map(launch => launch.role), ["director", "worker", "worker", "judge", "judge", "judge", "judge"]);
  const inspection = await f.workspace.createInspection(await f.workspace.resultRevision());
  assert.equal(await readFile(join(inspection.path, "a.txt"), "utf8"), "a\n");
  assert.equal(await readFile(join(inspection.path, "b.txt"), "utf8"), "b\n");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("overlapping write scopes and dependency edges prevent concurrent dispatch", async t => {
  for (const options of [{ independent: true, overlap: true }, { independent: false }]) {
    const f = await fixture(t, { ...options, slots: 2 });
    await f.coordinator.proposePlan();
    await secondWorker(f);
    await f.coordinator.start(true);
    assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
    assert.equal(f.peak(), 1);
  }
});

test("uncertain parallel usage waits for every worker and blocks all integration", async t => {
  const f = await fixture(t, { independent: true, slots: 2, requireOverlap: true, unknownWorkerUsage: true });
  await f.coordinator.proposePlan();
  await secondWorker(f);
  await f.coordinator.start(true);
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "blocked");
  assert.equal(f.peak(), 2);
  assert.equal(result.snapshot.budget.uncertain, 2);
  assert.deepEqual(result.snapshot.snapshot.tasks.map(task => task.status), ["held", "held"]);
  assert.equal(await f.workspace.resultRevision(), f.base);
  assert.equal(f.launches.filter(launch => launch.role === "judge").length, 0);
});

test("Director revision is a durable proposal and cannot modify already integrated contracts", async t => {
  const f = await fixture(t, { revision: true });
  await f.coordinator.proposePlan();
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.step()).kind, "progress");
  const original = f.store.get("run").snapshot.tasks[0];
  const proposed = await f.coordinator.proposeRevision("Use a more precise instruction");
  assert.equal(proposed.kind, "progress");
  assert.equal(proposed.snapshot.snapshot.pendingPlanRevision.tasks[0].id, "b");
  assert.equal(proposed.snapshot.snapshot.tasks[1].definition.instruction, "Create second file");
  assert.equal((await f.coordinator.step()).kind, "blocked");
  const reopened = new FactorySqliteStore(join(f.workspace.root, "..", "..", "factory.sqlite"));
  try {
    assert.equal(reopened.get("run").snapshot.pendingPlanRevision.request, "Use a more precise instruction");
    reopened.append("run", reopened.get("run").snapshot.sequence, { type: "plan.revision-accepted" });
  } finally { reopened.close(); }
  assert.deepEqual(f.store.get("run").snapshot.tasks[0], original);
  assert.equal(f.store.get("run").snapshot.tasks[1].definition.instruction, "Create second file precisely");
  await assert.rejects(f.coordinator.proposeOwnerRevision(JSON.stringify({ tasks: [{ ...plan.tasks[0], instruction: "Rewrite history" }] })), /attempted or finished/);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
});

test("owner revision validates full graph and discard leaves original plan intact", async t => {
  const f = await fixture(t);
  await f.coordinator.proposePlan();
  const original = f.store.get("run").snapshot.tasks;
  await assert.rejects(f.coordinator.proposeOwnerRevision(JSON.stringify({ tasks: [{ ...plan.tasks[0], dependencies: ["b"] }] })), /cycle/);
  await assert.rejects(f.coordinator.proposeOwnerRevision(JSON.stringify({ tasks: [{ ...plan.tasks[0], criteria: [{ id: "c", description: "Test", proof: { kind: "check", checkId: "unknown" } }] }] })), /Unknown approved/);
  await f.coordinator.proposeOwnerRevision(JSON.stringify({ tasks: [{ ...plan.tasks[1], instruction: "Changed" }] }));
  await assert.rejects(f.coordinator.start(true), /Pending plan revision/);
  f.store.append("run", f.store.get("run").snapshot.sequence, { type: "plan.revision-discarded" });
  assert.deepEqual(f.store.get("run").snapshot.tasks, original);
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
});

test("invalid plans retain actual rejected JSON and field error across reopen and retry without repository tools", async t => {
  const f = await fixture(t, { invalidAllPlans: true });
  const first = await f.coordinator.proposePlan();
  assert.equal(first.kind, "blocked");
  assert.match(first.reason, /Unknown approved check ID: not-approved/);
  assert.equal(first.snapshot.snapshot.tasks.length, 0);
  assert.equal(first.snapshot.budget.spent, 20);
  const diagnostic = first.snapshot.snapshot.lastPlanDiagnostic;
  assert.equal(diagnostic.attempt, 2);
  assert.equal(diagnostic.tokens, 10);
  assert.equal(JSON.parse(diagnostic.response).tasks[0].criteria[0].proof.checkId, "not-approved");
  const reopened = new FactorySqliteStore(join(f.workspace.root, "..", "..", "factory.sqlite"));
  try {
    assert.deepEqual(reopened.get("run").snapshot.lastPlanDiagnostic, diagnostic);
  } finally { reopened.close(); }
  await f.coordinator.proposePlan();
  assert.deepEqual(f.launches.map(launch => launch.access), ["read-only", "no-tools", "no-tools", "no-tools"]);
  assert.ok(f.directorPrompts[2].includes(diagnostic.response));
  assert.equal(f.store.get("run").snapshot.tasks.length, 0);
  const spent = f.store.get("run").budget.spent;
  f.store.append("run", f.store.get("run").snapshot.sequence, { type: "plan.reset" });
  assert.equal(f.store.get("run").snapshot.lastPlanDiagnostic, undefined);
  assert.equal(f.store.get("run").budget.spent, spent);
  await f.coordinator.proposePlan();
  assert.equal(f.launches[4].access, "read-only");
});

test("staged planning preserves discovery and synthesizes the complete plan without tools", async t => {
  const f = await fixture(t, { staged: true });
  const result = await f.coordinator.proposePlan();
  assert.equal(result.kind, "progress");
  assert.deepEqual(f.launches.map(launch => launch.access), ["read-only", "no-tools"]);
  assert.match(f.directorPrompts[1], /Synthesis stage/);
  assert.match(f.directorPrompts[1], /Repository discovery: a.txt and b.txt/);
  assert.equal(result.snapshot.snapshot.planDiscovery.summary, "Repository discovery: a.txt and b.txt; second task depends on first.");
  assert.deepEqual(result.snapshot.snapshot.tasks.map(task => task.definition), plan.tasks);
  assert.equal(result.snapshot.budget.spent, 20);
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.runUntilBlocked()).kind, "completed");
});

test("manual approval resumes a saved candidate without repeating the Worker or reviewing the same revision twice", async t => {
  const f = await fixture(t, { manual: true, autonomy: "autonomous" });
  await f.coordinator.proposePlan();
  const held = await f.coordinator.runUntilBlocked();
  assert.equal(held.kind, "blocked");
  assert.match(held.reason, /manual acceptance/);
  const task = held.snapshot.snapshot.tasks[0];
  assert.equal(task.status, "held");
  assert.equal(task.attempts, 1);
  const approve = revision => f.store.append("run", f.store.get("run").snapshot.sequence, {
    type: "task.manual-approved", taskId: "a", attemptId: task.attemptId, revision, criterionIds: ["manual"]
  });
  assert.throws(() => approve(f.base), /Candidate is not awaiting/);
  approve(task.candidateRevision);
  const reopened = new FactorySqliteStore(join(f.workspace.root, "..", "..", "factory.sqlite"));
  try { assert.equal(reopened.get("run").snapshot.tasks[0].manualApproval.revision, task.candidateRevision); }
  finally { reopened.close(); }
  const result = await f.coordinator.step();
  assert.equal(result.kind, "progress");
  assert.equal(result.snapshot.snapshot.tasks[0].status, "integrated");
  assert.equal(result.snapshot.snapshot.tasks[0].attempts, 1);
  assert.equal(await f.workspace.resultRevision(), task.candidateRevision);
  assert.deepEqual(f.launches.map(launch => launch.role), ["director", "worker", "judge"]);
  const next = await f.coordinator.step();
  assert.equal(next.snapshot.snapshot.tasks[1].status, "held");
  assert.equal(f.launches.filter(launch => launch.role === "worker").length, 2);
});

test("opt-in semantic acceptance integrates without owner approval and preserves proof provenance", async t => {
  const f = await fixture(t, { manual: true, semantic: true, autonomy: "autonomous", invalidJudgeFormat: true });
  f.store.append("run", 0, { type: "run.autonomous-acceptance", enabled: true });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed");
  assert.deepEqual(result.snapshot.snapshot.tasks.map(task => task.status), ["integrated", "integrated"]);
  assert.deepEqual(f.launches.filter(launch => launch.role === "judge").map(launch => launch.access), ["read-only", "no-tools", "read-only"]);
  assert.match(f.judgePrompts[1], /Unexpected or missing JSON fields/);
  assert.match(f.judgePrompts[1], /Observed actual file content/);
  for (const task of result.snapshot.snapshot.tasks) {
    assert.equal(task.manualApproval, undefined);
    assert.equal(task.gate.results[0].status, "unavailable");
    assert.equal(task.judge.semanticProofs[0].criterionId, "manual");
    assert.equal(task.integrationRevision, task.candidateRevision);
    assert.equal(task.attempts, 1);
  }
});

test("invalid semantic verdict retains diagnostics and Run rechecks the same candidate, not Worker", async t => {
  const f = await fixture(t, { manual: true, semantic: true, autonomy: "autonomous", invalidJudge: true });
  f.store.append("run", 0, { type: "run.autonomous-acceptance", enabled: true });
  await f.coordinator.proposePlan();
  const blocked = await f.coordinator.runUntilBlocked();
  assert.equal(blocked.kind, "blocked");
  assert.match(blocked.reason, /semantic criterion proofs/);
  const held = blocked.snapshot.snapshot.tasks[0];
  assert.equal(held.status, "held");
  assert.equal(held.reviewDiagnostic.revision, held.candidateRevision);
  assert.match(held.reviewDiagnostic.response, /semanticProofs/);
  assert.equal(await f.workspace.resultRevision(), f.base);
  const reopened = new FactorySqliteStore(join(f.workspace.root, "..", "..", "factory.sqlite"));
  try { assert.deepEqual(reopened.get("run").snapshot.tasks[0].reviewDiagnostic, held.reviewDiagnostic); }
  finally { reopened.close(); }
  const continued = await f.coordinator.step();
  assert.equal(continued.kind, "progress");
  assert.equal(continued.snapshot.snapshot.tasks[0].status, "integrated");
  assert.equal(continued.snapshot.snapshot.tasks[0].attempts, 1);
  assert.equal(f.launches.filter(launch => launch.role === "worker").length, 1);
});

test("semantic acceptance never overrides a failed executable check", async t => {
  const f = await fixture(t, { badWorker: true, autonomy: "autonomous" });
  f.store.append("run", 0, { type: "run.autonomous-acceptance", enabled: true });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "blocked");
  assert.equal(result.snapshot.snapshot.tasks[0].status, "held");
  assert.equal(await f.workspace.resultRevision(), f.base);
  assert.equal(f.launches.filter(launch => launch.role === "judge").length, 0);
});


test("unattended recovery preserves the failed gate, replans exhausted work and verifies the repaired candidate", async t => {
  const f = await fixture(t, { recover: true, recoverExhausted: true, autonomy: "autonomous" });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed");
  const task = result.snapshot.snapshot.tasks[0];
  assert.equal(task.attempts, 3);
  assert.equal(task.extraAttempts, 2);
  assert.equal(task.replanAttempts, 1);
  assert.deepEqual(task.definition.criteria, plan.tasks[0].criteria);
  assert.deepEqual(task.definition.allowedPaths, plan.tasks[0].allowedPaths);
  assert.equal(f.launches.filter(item => item.role === "director").length, 2);
});

test("unattended interactions resolve without owner input and missing usage is explicitly estimated", async t => {
  const f = await fixture(t, { recover: true, interaction: true, unknownWorkerUsage: true, autonomy: "autonomous" });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed");
  assert.equal(result.snapshot.budget.uncertain, 0);
  assert.equal(result.snapshot.budget.estimated, 100);
  const reservations = f.store.listReservations("run").filter(item => item.estimatedTokens !== undefined);
  assert.equal(reservations.length, 2);
  assert.ok(reservations.every(item => item.actualTokens === undefined && item.estimatedTokens === 50));
});


test("Critic prevents completion after a real failing input experiment, adds corrective work, reruns the experiment and obtains final acceptance", async t => {
  const f = await fixture(t, { critic: true, autonomy: "autonomous", recover: true, totalTokens: 2000 });
  await f.coordinator.proposePlan();
  await assert.rejects(async () => f.store.append("run", f.store.get("run").snapshot.sequence, { type: "task.started", taskId: "a", attemptId: "bypass", workerId: "worker-default" }), /requires Critic audit/);
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed");
  const snapshot = result.snapshot.snapshot;
  assert.deepEqual(snapshot.tasks.map(task => task.definition.id), ["a", "b", "c"]);
  assert.equal(snapshot.criticRequiredProbes.length, 1);
  assert.equal(snapshot.criticPendingProbes, undefined);
  assert.ok(snapshot.tasks.every(task => task.status === "integrated"));
  assert.equal(snapshot.criticProduct.probes[0].status, "passed");
  assert.equal(snapshot.criticProduct.probes[0].exitCode, 0);
  assert.equal(snapshot.criticProduct.probes[0].retest, true);
  assert.equal(snapshot.criticProduct.probes[0].input, "bad-input");
  assert.equal(result.snapshot.budget.criticSpent, 50);
  assert.equal(snapshot.criticAttempts.product, 2);
  assert.equal(snapshot.criticRepairs, 1);
  assert.equal(snapshot.criticFinalJudge.verdict, "accept");
  assert.equal(snapshot.criticFinalJudge.revision, await f.workspace.resultRevision());
  assert.equal(f.launches.filter(item => item.role === "critic").length, 5);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
});


for (const options of [{}, { perTaskTokens: 70 }]) {
  test("autonomous graph recovery preserves integrated work and original criteria after " + (options.perTaskTokens ? "per-task budget exhaustion" : "all retry and quick recovery attempts fail"), async t => {
    const f = await fixture(t, { recover: true, decompose: true, autonomy: "autonomous", totalTokens: 2000, ...options });
    await f.coordinator.proposePlan();
    await f.coordinator.step();
    const original = f.store.get("run").snapshot.tasks.find(task => task.definition.id === "a");
    assert.equal(original.status, "integrated");
    const result = await f.coordinator.runUntilBlocked();
    assert.equal(result.kind, "completed", result.reason);
    const snapshot = result.snapshot.snapshot;
    assert.deepEqual(snapshot.tasks.map(task => task.definition.id), ["a", "b-part", "b-accept", "tail"]);
    assert.deepEqual(snapshot.tasks[0], original);
    assert.ok(snapshot.tasks.every(task => task.status === "integrated"));
    assert.deepEqual(snapshot.tasks.find(task => task.definition.id === "b-accept").definition.criteria, plan.tasks[1].criteria);
    assert.deepEqual(snapshot.tasks.find(task => task.definition.id === "tail").definition.dependencies, ["b-accept"]);
    assert.ok(snapshot.tasks.find(task => task.definition.id === "b-accept").definition.dependencies.includes("b-part"));
    assert.ok(snapshot.tasks.find(task => task.definition.id === "b-part").definition.dependencies.includes("a"));
    const retired = snapshot.retiredTasks[0];
    assert.equal(retired.task.definition.id, "b");
    assert.equal(retired.task.attempts, options.perTaskTokens ? 1 : 4);
    assert.equal(retired.completionTaskId, "b-accept");
    assert.equal(f.store.submittedCandidates("run").filter(item => item.taskId === "b").length, retired.task.attempts);
    assert.ok(result.snapshot.budget.spent > 0);
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
  });
}


test("Director adapts beyond three rejected recovery proposals in the same unattended execution", async t => {
  const f = await fixture(t, { recover: true, decompose: true, autonomy: "autonomous", perTaskTokens: 70, totalTokens: 2000, invalidRecoveries: 4 });
  await f.coordinator.proposePlan();
  await f.coordinator.step();
  const integrated = f.store.get("run").snapshot.tasks[0];
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed", result.reason);
  assert.deepEqual(result.snapshot.snapshot.tasks[0], integrated);
  const retired = result.snapshot.snapshot.retiredTasks[0].task;
  assert.equal(retired.graphRecoveryFailures, 4);
  assert.equal(retired.graphRecoveryResponse, "malformed-4");
  assert.ok(result.snapshot.snapshot.tasks.every(task => task.status === "integrated"));
  assert.ok(f.directorPrompts.some(prompt => prompt.includes("Rejected recovery response") && prompt.includes("malformed-3")));
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
});


test("unlimited local execution keeps metering and completes without finite budget admission", async t => {
  const f = await fixture(t, { recover: true, unlimited: true, autonomy: "autonomous" });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed", result.reason);
  assert.equal(result.snapshot.budget.limit, null);
  assert.equal(result.snapshot.budget.remaining, null);
  assert.ok(result.snapshot.budget.spent > 0);
  assert.ok(result.snapshot.snapshot.tasks.every(task => task.status === "integrated"));
});

test("increasing an exhausted budget resumes the same graph without replaying integrated work", async t => {
  const f = await fixture(t, { recover: true, autonomy: "autonomous", totalTokens: 80, perTaskTokens: 80 });
  await f.coordinator.proposePlan();
  const stopped = await f.coordinator.runUntilBlocked();
  assert.equal(stopped.kind, "blocked");
  const original = stopped.snapshot.snapshot.tasks[0];
  assert.equal(original.status, "integrated", stopped.reason);
  const held = stopped.snapshot.snapshot.tasks[1];
  assert.equal(held.status, "held");
  assert.equal(held.reason, "Factory token budget exhausted");
  assert.equal(held.attempts, 1);
  assert.ok(held.candidateRevision);
  assert.ok(f.store.submittedCandidates("run").some(candidate => candidate.taskId === held.definition.id && candidate.revision === held.candidateRevision));
  const revision = await f.workspace.resultRevision();
  const spent = stopped.snapshot.budget.spent;
  const extended = f.store.updateBudget("run", stopped.snapshot.snapshot.sequence, { limits: { totalTokens: 500, perTaskTokens: 80 }, criticTokenBudget: null });
  assert.equal(extended.budget.spent, spent);
  assert.deepEqual(extended.snapshot.tasks, stopped.snapshot.snapshot.tasks);
  assert.equal(await f.workspace.resultRevision(), revision);
  const completed = await f.coordinator.runUntilBlocked();
  assert.equal(completed.kind, "completed", completed.reason);
  assert.deepEqual(completed.snapshot.snapshot.tasks[0], original);
  assert.equal(completed.snapshot.snapshot.tasks[1].attempts, held.attempts);
  assert.equal(completed.snapshot.snapshot.tasks[1].candidateRevision, held.candidateRevision);
  assert.ok(completed.snapshot.budget.spent > spent);
  assert.equal(f.launches.filter(item => item.role === "worker").length, 2);
});


test("owner-required product verification executes before model-selected experiments and prevents acceptance until fixed", async t => {
  const f = await fixture(t, { recover: true, critic: true, mandatoryFinal: true, autonomy: "autonomous", totalTokens: 2000 });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed", result.reason);
  const snapshot = result.snapshot.snapshot;
  assert.ok(snapshot.tasks.some(task => task.definition.id === "c" && task.status === "integrated"));
  assert.equal(snapshot.criticProduct.probes[0].checkId, "final-build");
  assert.equal(snapshot.criticProduct.probes[0].required, true);
  assert.equal(snapshot.criticProduct.probes[0].retest, true);
  assert.equal(snapshot.criticProduct.probes[0].status, "passed");
  assert.equal(snapshot.criticAttempts.product, 2);
  assert.equal(snapshot.criticFinalJudge.verdict, "accept");
});

test("repeated identical invalid recovery proposals stop spending without losing integrated work", async t => {
  const f = await fixture(t, { recover: true, decompose: true, autonomy: "autonomous", perTaskTokens: 70, totalTokens: 2000, invalidRecoveries: 10, repeatInvalid: true });
  await f.coordinator.proposePlan();
  await f.coordinator.step();
  const integrated = f.store.get("run").snapshot.tasks[0];
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "blocked");
  assert.match(result.reason, /Recovery stagnation/);
  assert.deepEqual(result.snapshot.snapshot.tasks[0], integrated);
  assert.equal(result.snapshot.snapshot.tasks.find(task => task.definition.id === "b").graphRecoveryFailures, 4);
});


test("autonomous plan review releases validated work after one remediation without looping or bypassing product verification", async t => {
  const f = await fixture(t, { recover: true, critic: true, planBlocking: true, autonomy: "autonomous", totalTokens: 2000 });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed", result.reason);
  const snapshot = result.snapshot.snapshot;
  assert.equal(snapshot.criticAttempts.plan, 1);
  assert.equal(snapshot.criticRepairs, 1);
  assert.ok(snapshot.criticPlanRelease);
  assert.equal(snapshot.criticPlan.findings[0].severity, "blocking");
  assert.ok(snapshot.tasks.every(task => task.status === "integrated"));
  assert.equal(snapshot.criticFinalJudge.verdict, "accept");
  assert.equal(snapshot.criticProduct.probes[0]?.status ?? "none", "none");
});

test("malformed advisory plan audit gets a format-only repair then dispatches workers, without inventing a passing audit", async t => {
  const f = await fixture(t, { recover: true, critic: true, planFormatFailure: true, autonomy: "autonomous", totalTokens: 2000 });
  await f.coordinator.proposePlan();
  const result = await f.coordinator.runUntilBlocked();
  assert.equal(result.kind, "completed", result.reason);
  assert.equal(result.snapshot.snapshot.criticAttempts.plan, 1);
  assert.equal(result.snapshot.snapshot.criticPlan, undefined);
  assert.match(result.snapshot.snapshot.criticPlanRelease.reason, /format correction failed/);
  assert.ok(f.launches.some(item => item.role === "critic" && item.access === "no-tools"));
  assert.equal(result.snapshot.snapshot.criticFinalJudge.verdict, "accept");
});


test("a previously exhausted Critic plan-repair window is resumable without replaying the expensive audit", async t => {
  const f = await fixture(t, { recover: true, critic: true, autonomy: "autonomous", totalTokens: 2000 });
  await f.coordinator.proposePlan();
  const append = event => f.store.append("run", f.store.get("run").snapshot.sequence, event);
  const { criticPlanKey } = await import("../dist/task-journal.js");
  const key = criticPlanKey(f.store.get("run").snapshot.tasks);
  append({ type: "critic.started", stage: "plan" });
  append({ type: "critic.audited", audit: { stage: "plan", revision: await f.workspace.resultRevision(), planKey: key, findings: [{ severity: "blocking", evidenceKind: "inspection", title: "Outstanding plan risk", evidence: "Existing plan audit", reproduction: "Inspect boundary", impact: "Possible defect" }], limitations: [], probes: [] } });
  for (let n = 0; n < 4; n++) append({ type: "critic.repair-started" });
  append({ type: "critic.diagnostic", reason: "Invalid JSON object: Bad control character" });
  const result = await f.coordinator.step();
  assert.equal(result.kind, "progress", result.reason);
  assert.match(result.snapshot.snapshot.criticPlanRelease.reason, /Invalid JSON object/);
  assert.equal(result.snapshot.snapshot.criticAttempts.plan, 1);
  assert.equal(result.snapshot.snapshot.criticRepairs, 4);
  assert.equal(f.launches.filter(item => item.role === "critic").length, 0);
  assert.equal((await f.coordinator.step()).kind, "progress");
  assert.ok(f.store.get("run").snapshot.tasks.some(task => task.status === "integrated"));
});


test("Critic sends blocking plan feedback to Director even without automatic acceptance switches, and a justified disposition releases work", async t => {
  const f = await fixture(t, { critic: true, planBlocking: true, planDisposition: true, autonomy: "autonomous", totalTokens: 2000 });
  await f.coordinator.proposePlan();
  assert.equal((await f.coordinator.step()).kind, "progress");
  const reviewed = f.store.get("run").snapshot;
  assert.equal(reviewed.criticPlan.findings[0].severity, "blocking");
  assert.equal((await f.coordinator.step()).kind, "progress");
  const released = f.store.get("run").snapshot;
  assert.match(released.criticPlanRelease.reason, /Director disposition/);
  assert.equal(released.tasks.length, 2);
  assert.ok(f.directorPrompts.some(prompt => prompt.includes("Missing integration")));
  assert.equal((await f.coordinator.step()).kind, "progress");
  assert.ok(f.store.get("run").snapshot.tasks.some(task => task.status === "integrated"));
});

test("strict owner plan is not vetoed or automatically revised by Critic findings", async t => {
  const f = await fixture(t, { critic: true, planBlocking: true, autonomy: "strict-plan", totalTokens: 2000 });
  await f.coordinator.submitOwnerPlan(JSON.stringify(plan));
  await f.coordinator.start(true);
  assert.equal((await f.coordinator.step()).kind, "progress");
  assert.equal((await f.coordinator.step()).kind, "progress");
  assert.match(f.store.get("run").snapshot.criticPlanRelease.reason, /strict plan/);
  assert.equal(f.launches.filter(item => item.role === "director").length, 0);
  assert.equal((await f.coordinator.step()).kind, "progress");
  assert.ok(f.store.get("run").snapshot.tasks.some(task => task.status === "integrated"));
});
