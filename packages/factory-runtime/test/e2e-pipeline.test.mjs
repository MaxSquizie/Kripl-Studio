import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { CapacityAllocator } from "../src/allocator.ts";
import { deriveAcceptancePhase, nextIntegrationStep, parseJudgeReview } from "../src/coordinator.ts";
import { GateError, GateRunner } from "../src/gate.ts";
import { GitWorkspaceHost } from "../src/git-workspace.ts";
import { proposeReplan } from "../src/journal.ts";
import { FactorySqliteStore } from "../src/store.ts";

const execFileAsync = promisify(execFile);

const RESULT_REF = "refs/heads/kripl/factory-result";

const BASE_ROLES = [
  { role: "worker", modelId: "local-a", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 },
  { role: "judge", modelId: "local-a", maxTokensPerTurn: 4000, maxAttempts: 2, timeoutMs: 60000 }
];

function nodeCommand(script, timeoutMs) {
  return { argv: [process.execPath, "-e", script], timeoutMs };
}

function commandCheck(id, description, script, timeoutMs = 60000) {
  return { id, description, kind: "command", ...nodeCommand(script, timeoutMs) };
}

const MANUAL_VISUAL = { id: "owner-visual", description: "Owner visual acceptance", kind: "manual" };
const UNIT_TESTS = commandCheck("unit-tests", "Run unit tests", "void 0");

function runCreated(runId, checks) {
  return {
    kind: "run_created",
    config: {
      id: runId,
      name: `Fabric ${runId}`,
      objective: "Prove the end-to-end factory pipeline semantics",
      totalTokenBudget: 100000,
      maxSteps: 20
    },
    roles: BASE_ROLES,
    checks
  };
}

function tasksAdded(tasks) {
  return { kind: "tasks_added", tasks };
}

function taskNode({ id, title, instruction, writeScope, dependsOn = [], checkIds, maxAttempts }) {
  return { id, title, instruction, writeScope, dependsOn, checkIds, maxAttempts };
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout;
}

async function createSourceRepository(root) {
  const repositoryPath = join(root, "source");
  await mkdir(repositoryPath, { recursive: true });
  await git(repositoryPath, ["init", "--initial-branch=main"]);
  await git(repositoryPath, ["config", "user.name", "E2E Test"]);
  await git(repositoryPath, ["config", "user.email", "e2e@kripl.local"]);
  await git(repositoryPath, ["config", "core.autocrlf", "false"]);
  await writeFile(join(repositoryPath, "seed.txt"), "seed\n");
  await git(repositoryPath, ["add", "seed.txt"]);
  await git(repositoryPath, ["commit", "-m", "seed"]);
  const revision = (await git(repositoryPath, ["rev-parse", "HEAD"])).trim();
  return { repositoryPath, revision };
}

class FakeAgentRuntime {
  constructor(id, role, responses) {
    this.id = id;
    this.role = role;
    this.responses = [...responses];
    this.calls = [];
    this.disposed = false;
  }

  async turn(request) {
    if (this.disposed) {
      throw new Error(`fake ${this.role} runtime "${this.id}" is disposed`);
    }
    this.calls.push(request);
    const response = this.responses.shift();
    if (response === undefined) {
      throw new Error(`no scripted ${this.role} response remains for "${this.id}"`);
    }
    return response;
  }

  async dispose() {
    this.disposed = true;
  }
}

async function createFixture(suffix) {
  const root = await mkdtemp(join(tmpdir(), `kripl-e2e-${randomBytes(5).toString("hex")}-${suffix}-`));
  const source = await createSourceRepository(root);
  const workspace = await GitWorkspaceHost.create({
    sourcePath: source.repositoryPath,
    privateRoot: join(root, "private"),
    resultRef: RESULT_REF
  });
  const databasePath = join(root, "factory.db");
  const store = new FactorySqliteStore(databasePath);
  return { root, source, workspace, store, databasePath };
}

async function disposeFixture(fixture) {
  fixture.store.close();
  await rm(fixture.root, { recursive: true, force: true });
}

async function seedRun(store, fixture, runId, checks, tasks) {
  store.createRunDraft({
    id: runId,
    name: `Fabric ${runId}`,
    objective: "Prove the end-to-end factory pipeline semantics",
    totalTokenBudget: 100000,
    maxSteps: 20,
    workspaceRoot: join(fixture.root, "private"),
    repositoryPath: fixture.workspace.repositoryPath,
    resultRef: RESULT_REF,
    roles: BASE_ROLES,
    checks
  });
  store.append(runId, [runCreated(runId, checks), tasksAdded(tasks)], 0);
}

async function driveAttempt(context, taskId, attemptNo) {
  const { store, workspace, gate, workerAgent, judgeAgent } = context;
  const runState = store.state(context.runId);
  const task = runState.tasks[taskId];
  const attemptId = `${taskId}#${attemptNo}`;
  const attempt = await workspace.beginAttempt(taskId, attemptId);
  const workerResponse = await workerAgent.turn({
    taskId,
    attemptId,
    workspacePath: attempt.worktreePath,
    writeScope: [...task.node.writeScope]
  });
  for (const [relativePath, content] of Object.entries(workerResponse.files)) {
    const target = join(attempt.worktreePath, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const sealed = await workspace.sealAttempt(attempt, task.node.writeScope);
  const commandCheckIds = task.node.checkIds.filter((checkId) =>
    runState.checks.some((check) => check.id === checkId && check.kind === "command")
  );
  const commandEvidence = await gate.runAll(
    commandCheckIds.map((checkId) => ({ taskId, attemptId, checkId, revision: sealed.revision }))
  );
  store.append(
    context.runId,
    [
      { kind: "attempt_started", taskId, attemptId, attemptNo },
      { kind: "candidate_sealed", taskId, attemptId, revision: sealed.revision, files: sealed.files },
      ...commandEvidence.map((result) => ({
        kind: "evidence_recorded",
        taskId,
        attemptId,
        checkId: result.checkId,
        revision: result.revision,
        outcome: result.outcome
      }))
    ],
    store.sequence(context.runId)
  );
  const judgeResponse = await judgeAgent.turn({ taskId, attemptId, revision: sealed.revision });
  const review = parseJudgeReview(JSON.parse(judgeResponse));
  store.append(
    context.runId,
    [
      {
        kind: "judge_reviewed",
        taskId,
        attemptId,
        revision: sealed.revision,
        verdict: review.verdict,
        findings: review.findings
      }
    ],
    store.sequence(context.runId)
  );
  return { attempt, sealed, commandEvidence };
}

function ownerAcceptance(taskId, attemptId, revision) {
  return { kind: "owner_acceptance_recorded", taskId, attemptId, revision };
}

function integrationIntent(taskId, attemptId, candidateRevision, previousRevision) {
  return {
    kind: "integration_intent_recorded",
    intent: { taskId, attemptId, candidateRevision, previousRevision }
  };
}

test("e2e: a manual-proof task holds at acceptance and continues to integration only after a journaled owner acceptance", async () => {
  const fixture = await createFixture("acceptance");
  try {
    const { source, store, workspace, databasePath } = fixture;
    const runId = "fabric-acceptance";
    await seedRun(store, fixture, runId, [UNIT_TESTS, MANUAL_VISUAL], [
      taskNode({
        id: "t1",
        title: "Manual-criteria target",
        instruction: "Produce a candidate with a manual proof criterion",
        writeScope: ["src/base/"],
        checkIds: ["unit-tests", "owner-visual"],
        maxAttempts: 2
      })
    ]);

    const workerAgent = new FakeAgentRuntime("worker-1", "worker", [
      { files: { "src/base/main.ts": "export const factoryReady = true;\n" } }
    ]);
    const judgeAgent = new FakeAgentRuntime("judge-1", "judge", [
      JSON.stringify({ role: "judge", verdict: "accept", findings: ["matches the task contract"] })
    ]);
    const gate = await GateRunner.create({
      repositoryPath: workspace.repositoryPath,
      inspectionRoot: join(fixture.root, "inspection")
    });
    gate.registerCommand({ id: "unit-tests", description: "Run unit tests", argv: UNIT_TESTS.argv });

    const driven = await driveAttempt(
      { runId, store, workspace, gate, workerAgent, judgeAgent },
      "t1",
      1
    );
    assert.equal(driven.commandEvidence.length, 1);
    assert.equal(driven.commandEvidence[0].outcome, "passed");
    assert.equal(workerAgent.calls.length, 1);
    assert.equal(judgeAgent.calls.length, 1);

    const held = store.state(runId);
    assert.equal(held.tasks.t1.status, "in_progress");
    assert.equal(deriveAcceptancePhase(held, "t1"), "acceptance_hold");
    assert.equal(nextIntegrationStep(held, "t1"), null);
    assert.equal(await workspace.resultRevision(), null);
    assert.deepEqual(store.listPendingIntents(runId), []);

    assert.throws(
      () => store.append(runId, [integrationIntent("t1", "t1#1", driven.sealed.revision, source.revision)], store.sequence(runId)),
      /missing owner acceptance for manual check "owner-visual"/i
    );
    assert.throws(
      () => store.append(runId, [ownerAcceptance("t1", "t1#1", "never-sealed")], store.sequence(runId)),
      /owner acceptance revision does not match/i
    );
    assert.equal(store.state(runId).acceptances["t1#1"], undefined);

    store.append(runId, [ownerAcceptance("t1", "t1#1", driven.sealed.revision)], store.sequence(runId));
    const ready = store.state(runId);
    assert.equal(deriveAcceptancePhase(ready, "t1"), "integration_ready");
    const step = nextIntegrationStep(ready, "t1");
    assert.deepEqual(step, { taskId: "t1", attemptId: "t1#1", candidateRevision: driven.sealed.revision });

    const preparation = await workspace.prepareIntegration(step.candidateRevision);
    assert.equal(preparation.kind, "initial");

    store.recordIntegrationIntent(
      runId,
      { taskId: "t1", attemptId: "t1#1", candidateRevision: step.candidateRevision, previousRevision: source.revision },
      store.sequence(runId)
    );
    assert.equal(store.state(runId).tasks.t1.status, "integrating");

    await workspace.promote(step.candidateRevision, null, driven.commandEvidence);
    const observed = await workspace.resultRevision();
    assert.equal(observed, step.candidateRevision);
    store.observeIntegrationRef(runId, "t1", observed);
    assert.equal(store.reconcileIntegration(runId, "t1"), "integrated");

    const integrated = store.state(runId);
    assert.equal(integrated.tasks.t1.status, "integrated");
    assert.equal(deriveAcceptancePhase(integrated, "t1"), "worker_done");
    assert.equal(nextIntegrationStep(integrated, "t1"), null);
    assert.deepEqual(store.listPendingIntents(runId), []);

    const diff = await workspace.candidateDiff(step.candidateRevision, "src/base/main.ts");
    assert.match(diff, /factoryReady/);
    assert.equal((await git(source.repositoryPath, ["rev-parse", "HEAD"])).trim(), source.revision);

    store.close();
    const reopened = FactorySqliteStore.open(databasePath);
    try {
      assert.equal(reopened.schemaVersion, 3);
      assert.deepEqual(reopened.state(runId), integrated);
    } finally {
      reopened.close();
    }
  } finally {
    await disposeFixture(fixture);
  }
});

test("e2e: failed and unavailable gate evidence are never integrated and stay fail-closed", async () => {
  const fixture = await createFixture("evidence");
  try {
    const { source, store, workspace, root } = fixture;
    const runId = "fabric-evidence";
    const failingCheck = commandCheck("failcheck", "Exits with a nonzero code", "process.exit(3)");
    const missingExecutable = join(root, "missing-check-executable.exe");
    const unavailableCheck = { id: "missingcheck", description: "Executable is not available", kind: "command", argv: [missingExecutable], timeoutMs: 60000 };
    await seedRun(store, fixture, runId, [failingCheck, unavailableCheck], [
      taskNode({
        id: "tfail",
        title: "Failing-check target",
        instruction: "Produce a candidate whose command check fails",
        writeScope: ["src/fail/"],
        checkIds: ["failcheck"],
        maxAttempts: 2
      }),
      taskNode({
        id: "tunavail",
        title: "Unavailable-check target",
        instruction: "Produce a candidate whose command check is unavailable",
        writeScope: ["src/unavail/"],
        checkIds: ["missingcheck"],
        maxAttempts: 2
      })
    ]);

    const gate = await GateRunner.create({
      repositoryPath: workspace.repositoryPath,
      inspectionRoot: join(fixture.root, "inspection")
    });
    gate.registerCommand({ id: "failcheck", description: failingCheck.description, argv: failingCheck.argv });
    gate.registerCommand({ id: "missingcheck", description: unavailableCheck.description, argv: unavailableCheck.argv });

    const judgeAgent = new FakeAgentRuntime("judge-2", "judge", [
      JSON.stringify({ role: "judge", verdict: "accept", findings: ["first"] }),
      JSON.stringify({ role: "judge", verdict: "accept", findings: ["second"] })
    ]);

    const failed = await driveAttempt(
      {
        runId,
        store,
        workspace,
        gate,
        workerAgent: new FakeAgentRuntime("worker-fail", "worker", [
          { files: { "src/fail/main.ts": "export const broken = true;\n" } }
        ]),
        judgeAgent
      },
      "tfail",
      1
    );
    assert.equal(failed.commandEvidence[0].outcome, "failed");

    const unavailable = await driveAttempt(
      {
        runId,
        store,
        workspace,
        gate,
        workerAgent: new FakeAgentRuntime("worker-unavail", "worker", [
          { files: { "src/unavail/main.ts": "export const unproven = true;\n" } }
        ]),
        judgeAgent
      },
      "tunavail",
      1
    );
    assert.equal(unavailable.commandEvidence[0].outcome, "unavailable");

    const state = store.state(runId);
    assert.equal(state.reviews["tfail#1"].verdict, "accept");
    assert.equal(state.reviews["tunavail#1"].verdict, "accept");

    for (const [taskId, attemptId, sealed, checkId, outcome] of [
      ["tfail", "tfail#1", failed.sealed, "failcheck", "failed"],
      ["tunavail", "tunavail#1", unavailable.sealed, "missingcheck", "unavailable"]
    ]) {
      assert.equal(state.tasks[taskId].status, "in_progress");
      assert.notEqual(deriveAcceptancePhase(state, taskId), "integration_ready");
      assert.equal(nextIntegrationStep(state, taskId), null);
      assert.throws(
        () => store.append(runId, [integrationIntent(taskId, attemptId, sealed.revision, source.revision)], store.sequence(runId)),
        new RegExp(`evidence for check "${checkId}" on attempt "${attemptId}" is "${outcome}" and blocks integration`, "i")
      );
      assert.throws(
        () => store.append(runId, [ownerAcceptance(taskId, attemptId, sealed.revision)], store.sequence(runId)),
        new RegExp(`"${outcome}" and blocks acceptance`, "i")
      );
    }

    assert.equal(store.state(runId).acceptances["tfail#1"], undefined);
    assert.equal(store.state(runId).acceptances["tunavail#1"], undefined);
    assert.deepEqual(store.listPendingIntents(runId), []);
    assert.equal(await workspace.resultRevision(), null);
    assert.equal((await git(source.repositoryPath, ["rev-parse", "HEAD"])).trim(), source.revision);
  } finally {
    await disposeFixture(fixture);
  }
});

test("e2e: exhausted attempts journal a replan proposal that blocks dispatch until accepted or discarded without rewriting attempted contracts", async () => {
  const fixture = await createFixture("replan");
  try {
    const { store } = fixture;
    const runId = "fabric-replan-accept";
    const discardRunId = "fabric-replan-discard";
    const tslow = taskNode({
      id: "tslow",
      title: "Broken target",
      instruction: "Its only command check always fails",
      writeScope: ["src/broken/"],
      checkIds: ["unit-tests"],
      maxAttempts: 1
    });
    const tq = taskNode({
      id: "tq",
      title: "Queued target",
      instruction: "Waits behind the replan proposal",
      writeScope: ["src/queued/"],
      checkIds: ["unit-tests"],
      maxAttempts: 2
    });
    await seedRun(store, fixture, runId, [UNIT_TESTS], [tslow, tq]);
    await seedRun(store, fixture, discardRunId, [UNIT_TESTS], [
      taskNode({ ...tslow, id: "dslow" }),
      taskNode({ ...tq, id: "dq", writeScope: ["src/dq/"] })
    ]);

    const attemptStarted = (taskId, attemptNo) => ({
      kind: "attempt_started",
      taskId,
      attemptId: `${taskId}#${attemptNo}`,
      attemptNo
    });
    const taskFailed = (taskId, attemptNo, reason) => ({
      kind: "task_failed",
      taskId,
      attemptId: `${taskId}#${attemptNo}`,
      attemptNo,
      reason
    });
    const revisedTq = { ...tq, title: "Queued target rewritten", instruction: "New instruction for a never-started task" };
    const tnew = taskNode({
      id: "tnew",
      title: "Added by replan",
      instruction: "A task introduced by the accepted replan",
      writeScope: ["src/new/"],
      checkIds: ["unit-tests"],
      maxAttempts: 2
    });

    store.append(runId, [attemptStarted("tslow", 1)], store.sequence(runId));
    store.append(runId, [taskFailed("tslow", 1, "worker exceeded its bounded attempts")], store.sequence(runId));
    assert.equal(store.state(runId).tasks.tslow.status, "failed");

    assert.throws(
      () => store.append(runId, [
        { kind: "replan_proposed", tasks: [{ ...tslow, title: "Rewritten broken target" }] }
      ], store.sequence(runId)),
      /immutable/i
    );
    assert.equal(store.state(runId).replanProposal, null);

    const exhaustionProposal = proposeReplan(store.state(runId));
    assert.ok(exhaustionProposal);
    assert.equal(exhaustionProposal.kind, "replan_proposed");
    store.append(runId, [exhaustionProposal], store.sequence(runId));
    assert.notEqual(store.state(runId).replanProposal, null);

    assert.throws(
      () => store.append(runId, [attemptStarted("tq", 1)], store.sequence(runId)),
      /blocked while a replan proposal is pending/i
    );
    assert.throws(
      () => store.append(runId, [{ kind: "replan_proposed", tasks: [revisedTq] }], store.sequence(runId)),
      /already pending/i
    );

    store.append(runId, [{ kind: "replan_accepted" }], store.sequence(runId));
    const accepted = store.state(runId);
    assert.equal(accepted.replanProposal, null);
    assert.equal(accepted.tasks.tslow.node.id, "tslow");
    assert.equal(accepted.tasks.tslow.node.title, "Broken target");
    assert.equal(accepted.tasks.tslow.node.maxAttempts, 1);
    assert.equal(accepted.tasks.tslow.attemptCount, 1);
    assert.equal(accepted.tasks.tslow.status, "failed");
    assert.equal(accepted.tasks.tq.node.instruction, "Waits behind the replan proposal");
    assert.equal(accepted.tasks.tnew, undefined);

    assert.throws(
      () => store.append(runId, [{ kind: "replan_accepted" }], store.sequence(runId)),
      /no replan proposal is pending/i
    );

    const secondProposal = proposeReplan(store.state(runId));
    assert.ok(secondProposal);
    store.append(runId, [{ kind: "replan_proposed", tasks: [revisedTq, tnew] }], store.sequence(runId));
    assert.throws(
      () => store.append(runId, [attemptStarted("tq", 1)], store.sequence(runId)),
      /blocked while a replan proposal is pending/i
    );
    store.append(runId, [{ kind: "replan_accepted" }], store.sequence(runId));
    const revised = store.state(runId);
    assert.equal(revised.tasks.tq.node.instruction, "New instruction for a never-started task");
    assert.equal(revised.tasks.tnew.status, "queued");
    assert.equal(revised.tasks.tnew.attemptCount, 0);
    assert.equal(revised.tasks.tslow.node.title, "Broken target");
    assert.equal(revised.tasks.tslow.attemptCount, 1);

    store.append(runId, [attemptStarted("tq", 1)], store.sequence(runId));
    assert.equal(store.state(runId).tasks.tq.status, "in_progress");

    store.append(discardRunId, [attemptStarted("dslow", 1)], store.sequence(discardRunId));
    store.append(discardRunId, [taskFailed("dslow", 1, "bounded attempts exhausted")], store.sequence(discardRunId));
    const discardProposal = proposeReplan(store.state(discardRunId));
    assert.ok(discardProposal);
    store.append(discardRunId, [discardProposal], store.sequence(discardRunId));
    assert.throws(
      () => store.append(discardRunId, [attemptStarted("dq", 1)], store.sequence(discardRunId)),
      /blocked while a replan proposal is pending/i
    );
    store.append(discardRunId, [{ kind: "replan_discarded" }], store.sequence(discardRunId));
    assert.equal(store.state(discardRunId).replanProposal, null);
    store.append(discardRunId, [attemptStarted("dq", 1)], store.sequence(discardRunId));
    assert.equal(store.state(discardRunId).tasks.dq.status, "in_progress");
    assert.equal(store.state(discardRunId).tasks.dslow.node.title, "Broken target");
  } finally {
    await disposeFixture(fixture);
  }
});

test("e2e: the gate rejects unknown check IDs and fails closed on timeout and dirty inspection checkouts", async () => {
  const fixture = await createFixture("gate");
  try {
    const { root, workspace } = fixture;
    const gate = await GateRunner.create({
      repositoryPath: workspace.repositoryPath,
      inspectionRoot: join(fixture.root, "inspection")
    });
    const marker = join(root, "marker.txt");
    gate.registerCommand({
      id: "sleeper",
      description: "Sleeps far longer than the bounded timeout",
      argv: [process.execPath, "-e", "setTimeout(() => undefined, 20000)"],
      timeoutMs: 500
    });
    gate.registerCommand({
      id: "mutator",
      description: "Writes a file into the checkout",
      argv: [process.execPath, "-e", 'require("node:fs").writeFileSync("dirty.txt", "x")']
    });

    assert.throws(
      () => gate.registerCommand({ id: "relative", description: "Relative executable", argv: ["node", "-e", ""] }),
      (error) => error instanceof GateError && /absolute executable path/i.test(error.message)
    );

    const head = (await git(workspace.repositoryPath, ["rev-parse", "HEAD"])).trim();
    const unknown = await gate.run({ taskId: "t1", attemptId: "t1#1", checkId: "ghost-check", revision: head });
    assert.equal(unknown.outcome, "unavailable");
    assert.match(unknown.detail, /unknown check id/i);

    const commandString = await gate.run({
      taskId: "t1",
      attemptId: "t1#1",
      checkId: `${process.execPath} -e require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`,
      revision: head
    });
    assert.equal(commandString.outcome, "unavailable");
    assert.match(commandString.detail, /unknown check id/i);

    const timedOut = await gate.run({ taskId: "t1", attemptId: "t1#1", checkId: "sleeper", revision: head });
    assert.equal(timedOut.outcome, "unavailable");
    assert.match(timedOut.detail, /timed out/i);

    const dirty = await gate.run({ taskId: "t1", attemptId: "t1#1", checkId: "mutator", revision: head });
    assert.equal(dirty.outcome, "unavailable");
    assert.match(dirty.detail, /mutated/i);

    const unknownOutcome = gate.runAll([
      { taskId: "t1", attemptId: "t1#1", checkId: "ghost-check", revision: head },
      { taskId: "t1", attemptId: "t1#1", checkId: "ghost-check", revision: head }
    ]);
    const deduplicated = await unknownOutcome;
    assert.equal(deduplicated.length, 1);
    assert.equal(deduplicated[0].outcome, "unavailable");

    const markerExists = access(marker).then(
      () => true,
      () => false
    );
    assert.equal(await markerExists, false);
  } finally {
    await disposeFixture(fixture);
  }
});

test("e2e: a pinned model assignment waits for its model instead of switching and never falls back to a cloud model", async () => {
  const allocator = new CapacityAllocator({
    entries: [
      {
        model: { provider: "local-openai", id: "local-a", name: "Local A", local: true },
        role: "worker",
        capabilities: ["text"],
        resourceGroups: ["gpu-0"],
        capacity: 1
      },
      {
        model: { provider: "local-openai", id: "local-b", name: "Local B", local: true },
        role: "worker",
        capabilities: ["text"],
        resourceGroups: ["gpu-0"],
        capacity: 1
      }
    ],
    resourceGroups: [{ id: "gpu-0", capacity: 2 }]
  });

  assert.ok(allocator.listModels().every((model) => model.local === true));

  const pinnedRequest = { modelId: "local-a", role: "worker", capabilities: ["text"], resourceGroups: ["gpu-0"] };
  const blocker = allocator.acquire({ ...pinnedRequest });
  assert.equal(blocker.modelId, "local-a");

  assert.throws(
    () => allocator.acquire(pinnedRequest),
    /no available capacity for model "local-a" role "worker"/i
  );
  assert.throws(
    () => allocator.acquire({ modelId: "cloud-a", role: "worker", capabilities: ["text"], resourceGroups: ["gpu-0"] }),
    /no available capacity/i
  );
  assert.equal(allocator.snapshot().entries.find((entry) => entry.modelId === "local-b").free, 1);

  const release = new Promise((resolve) => setTimeout(() => {
    allocator.release(blocker.leaseId);
    resolve();
  }, 50));

  const deadline = Date.now() + 5000;
  let leased = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      leased = allocator.acquire(pinnedRequest);
      break;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  await release;

  assert.ok(leased, `the pinned model never became available: ${String(lastError)}`);
  assert.equal(leased.modelId, "local-a");
  assert.equal(allocator.snapshot().entries.find((entry) => entry.modelId === "local-b").free, 1);
  assert.ok(allocator.listModels().every((model) => model.local === true));
});