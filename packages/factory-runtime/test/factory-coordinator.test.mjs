import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { FactoryCoordinator, FactoryCoordinatorError } from "../src/factory-coordinator.ts";
import { DomainValidationError } from "../src/graph.ts";
import { FactorySqliteStore, FactoryStoreError, StaleSequenceError } from "../src/store.ts";
import { GitWorkspaceError, GitWorkspaceHost } from "../src/git-workspace.ts";
import { GateRunner } from "../src/gate.ts";

const execFileAsync = promisify(execFile);

const RESULT_REF = "refs/heads/kripl/factory-result";

const BASE_ROLES = [
  { role: "worker", modelId: "local-a", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 },
  { role: "judge", modelId: "local-a", maxTokensPerTurn: 4000, maxAttempts: 2, timeoutMs: 60000 }
];

const UNIT_TESTS = {
  id: "unit-tests",
  description: "Run unit tests",
  kind: "command",
  argv: [process.execPath, "-e", "void 0"],
  timeoutMs: 60000
};

function taskNode(id, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    instruction: `Prove the planning operation behavior for ${id}`,
    writeScope: [`src/${id}/`],
    dependsOn: [],
    checkIds: ["unit-tests"],
    maxAttempts: 2,
    ...overrides
  };
}

function directorPlan(tasks) {
  return { role: "director", tasks };
}

function directorPlanResponse(tasks) {
  return JSON.stringify(directorPlan(tasks));
}

class ScriptedAgentHost {
  constructor(responses) {
    this.responses = [...responses];
    this.calls = [];
    this.disposed = false;
  }

  async runTurn(request) {
    if (this.disposed) {
      throw new Error("the scripted agent-turn host is disposed");
    }
    this.calls.push(request);
    const next = this.responses.shift();
    if (next === undefined) {
      throw new Error("no scripted director response remains");
    }
    return { role: request.role, turnSessionId: null, response: next, usage: null };
  }

  async dispose() {
    this.disposed = true;
  }
}

class SteppingAgentHost {
  constructor(taskId, responses) {
    this.taskId = taskId;
    this.scripted = new ScriptedAgentHost(responses);
    this.workerCalls = [];
    this.judgeCalls = [];
  }

  async runTurn(request) {
    if (request.role === "worker") {
      this.workerCalls.push(request);
      const attemptDirectory = join(request.worktreePath, "src", this.taskId);
      await mkdir(attemptDirectory, { recursive: true });
      await writeFile(
        join(attemptDirectory, `artifact-${this.workerCalls.length}.txt`),
        `worker turn ${this.workerCalls.length}\n`
      );
    } else {
      this.judgeCalls.push(request);
    }
    const turn = await this.scripted.runTurn(request);
    return { ...turn, usage: { inputTokens: 120, outputTokens: 80 } };
  }

  async dispose() {
    await this.scripted.dispose();
  }
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout;
}

async function createSourceRepository(root) {
  const repositoryPath = join(root, "source");
  await mkdir(repositoryPath, { recursive: true });
  await git(repositoryPath, ["init", "--initial-branch=main"]);
  await git(repositoryPath, ["config", "user.name", "Planning Test"]);
  await git(repositoryPath, ["config", "user.email", "planning@kripl.local"]);
  await git(repositoryPath, ["config", "core.autocrlf", "false"]);
  await writeFile(join(repositoryPath, "seed.txt"), "seed\n");
  await git(repositoryPath, ["add", "seed.txt"]);
  await git(repositoryPath, ["commit", "-m", "seed"]);
  const revision = (await git(repositoryPath, ["rev-parse", "HEAD"])).trim();
  return { repositoryPath, revision };
}

async function createFixture(suffix) {
  const root = await mkdtemp(join(tmpdir(), `kripl-planning-${randomBytes(5).toString("hex")}-${suffix}-`));
  const source = await createSourceRepository(root);
  const workspace = await GitWorkspaceHost.create({
    sourcePath: source.repositoryPath,
    privateRoot: join(root, "private"),
    resultRef: RESULT_REF
  });
  const databasePath = join(root, "factory.db");
  const store = new FactorySqliteStore(databasePath);
  const gate = await GateRunner.create({
    repositoryPath: workspace.repositoryPath,
    inspectionRoot: join(root, "inspection")
  });
  return { root, source, workspace, gate, store, databasePath };
}

async function disposeFixture(fixture) {
  fixture.store.close();
  await rm(fixture.root, { recursive: true, force: true });
}

function seedRunDraft(store, fixture, runId) {
  store.createRunDraft({
    id: runId,
    name: `Fabric ${runId}`,
    objective: "Prove the committed planning operation contracts",
    totalTokenBudget: 100000,
    maxSteps: 20,
    workspaceRoot: join(fixture.root, "private"),
    repositoryPath: fixture.workspace.repositoryPath,
    resultRef: RESULT_REF,
    roles: BASE_ROLES,
    checks: [UNIT_TESTS]
  });
}

test("initiatePlanning", async () => {
  const fixture = await createFixture("initiate");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-initiate";
    seedRunDraft(store, fixture, runId);
    const agentHost = new ScriptedAgentHost([directorPlanResponse([taskNode("t1")])]);
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    assert.throws(
      () => coordinator.initiatePlanning("exec-1", runId, "autonomous", 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /no execution is active for this coordinator/.test(error.message)
    );

    coordinator.startExecution("exec-1");

    assert.throws(
      () => coordinator.initiatePlanning("exec-1", runId, "supervised", 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /unknown planning mode "supervised"/.test(error.message)
    );
    assert.throws(
      () => coordinator.initiatePlanning("exec-2", runId, "autonomous", 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /execution "exec-2" does not match the active execution "exec-1"/.test(error.message)
    );
    assert.throws(
      () => coordinator.initiatePlanning("exec-1", "  ", "autonomous", 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /run id must be a non-empty string/.test(error.message)
    );
    assert.throws(
      () => coordinator.initiatePlanning("exec-1", "missing-run", "autonomous", 0),
      (error) =>
        error instanceof FactoryStoreError &&
        /unknown run "missing-run"/.test(error.message)
    );

    const freshId = "fabric-fresh-slate";
    seedRunDraft(store, fixture, freshId);
    assert.throws(
      () => coordinator.initiatePlanning("exec-1", freshId, "plan-first", 1.5),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /expectedSequence must be a non-negative integer/.test(error.message)
    );
    assert.throws(
      () => coordinator.initiatePlanning("exec-1", freshId, "plan-first", 3),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === 0 &&
        /stale journal sequence: current sequence is 0/.test(error.message)
    );

    const initiation = coordinator.initiatePlanning("exec-1", runId, "autonomous", 0);
    assert.deepEqual(initiation, {
      runId,
      executionId: "exec-1",
      mode: "autonomous",
      sequence: store.sequence(runId)
    });
    assert.ok(initiation.sequence > 0);
    const state = store.state(runId);
    assert.equal(state.config.id, runId);
    assert.equal(state.config.objective, "Prove the committed planning operation contracts");
    assert.deepEqual(state.roles, BASE_ROLES);
    assert.deepEqual(state.checks, [UNIT_TESTS]);
    assert.equal(store.listRuns().find((entry) => entry.id === runId).draft, false);
    assert.equal(agentHost.calls.length, 0);

    assert.throws(
      () => coordinator.initiatePlanning("exec-1", runId, "strict-plan", initiation.sequence),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /planning is already initiated for run "fabric-initiate"/.test(error.message)
    );
  } finally {
    await disposeFixture(fixture);
  }
});

test("submitOwnerPlan", async () => {
  const fixture = await createFixture("owner-plan");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-owner-plan";
    const shapeId = "fabric-owner-plan-shape";
    seedRunDraft(store, fixture, runId);
    seedRunDraft(store, fixture, shapeId);
    const agentHost = new ScriptedAgentHost([directorPlanResponse([taskNode("t1")])]);
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    const plan = directorPlan([taskNode("t1"), taskNode("t2", { dependsOn: ["t1"] })]);

    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", runId, plan, 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /no execution is active for this coordinator/.test(error.message)
    );

    coordinator.startExecution("exec-1");

    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", "missing-run", plan, 0),
      (error) =>
        error instanceof FactoryStoreError &&
        /unknown run "missing-run"/.test(error.message)
    );
    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", runId, plan, 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /run "fabric-owner-plan" has no created planning configuration/.test(error.message)
    );

    const initiation = coordinator.initiatePlanning("exec-1", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan("exec-1", runId, plan, initiation.sequence);
    assert.deepEqual(submission, {
      runId,
      executionId: "exec-1",
      taskIds: ["t1", "t2"],
      sequence: store.sequence(runId)
    });
    assert.ok(submission.sequence > initiation.sequence);
    const planned = store.state(runId);
    assert.equal(planned.tasks.t1.status, "queued");
    assert.deepEqual(planned.tasks.t2.node.dependsOn, ["t1"]);

    store.append(runId, [{ kind: "replan_proposed", tasks: [taskNode("t1", { title: "Rewritten t1" })] }], submission.sequence);
    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", runId, plan, store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /run "fabric-owner-plan" already carries a plan and accepts the owner plan only once/.test(error.message)
    );

    const shapeInitiation = coordinator.initiatePlanning("exec-1", shapeId, "plan-first", 0);

    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", shapeId, [], shapeInitiation.sequence),
      (error) =>
        error instanceof DomainValidationError &&
        /plan submission must be a JSON object/.test(error.message)
    );
    assert.throws(
      () =>
        coordinator.submitOwnerPlan(
          "exec-1",
          shapeId,
          { role: "director", tasks: [taskNode("t1")], notes: "extra" },
          shapeInitiation.sequence
        ),
      (error) =>
        error instanceof DomainValidationError &&
        /plan submission must not contain the field "notes"/.test(error.message)
    );
    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", shapeId, directorPlan([]), shapeInitiation.sequence),
      (error) =>
        error instanceof DomainValidationError &&
        /plan submission tasks must be a non-empty array/.test(error.message)
    );
    assert.throws(
      () =>
        coordinator.submitOwnerPlan(
          "exec-1",
          shapeId,
          { role: "worker", tasks: [taskNode("t1")] },
          shapeInitiation.sequence
        ),
      (error) =>
        error instanceof DomainValidationError &&
        /plan submission role must be pinned to "director"/.test(error.message)
    );
    assert.throws(
      () =>
        coordinator.submitOwnerPlan(
          "exec-1",
          shapeId,
          directorPlan([taskNode("t1", { title: "   " })]),
          shapeInitiation.sequence
        ),
      (error) =>
        error instanceof DomainValidationError &&
        /plan task at index 0 title must be a non-empty bounded string/.test(error.message)
    );
    assert.throws(
      () =>
        coordinator.submitOwnerPlan(
          "exec-1",
          shapeId,
          directorPlan([taskNode("t1", { maxAttempts: 0 })]),
          shapeInitiation.sequence
        ),
      (error) =>
        error instanceof DomainValidationError &&
        /plan task at index 0 maxAttempts must be a positive integer/.test(error.message)
    );
    assert.throws(
      () =>
        coordinator.submitOwnerPlan(
          "exec-1",
          shapeId,
          directorPlan([taskNode("t1", { writeScope: [] })]),
          shapeInitiation.sequence
        ),
      (error) =>
        error instanceof DomainValidationError &&
        /requires a non-empty write scope/.test(error.message)
    );
    assert.throws(
      () =>
        coordinator.submitOwnerPlan(
          "exec-1",
          shapeId,
          directorPlan([taskNode("t1", { checkIds: ["ghost-check"] })]),
          shapeInitiation.sequence
        ),
      (error) =>
        error instanceof DomainValidationError &&
        /references unknown check id "ghost-check"/.test(error.message)
    );
    assert.throws(
      () =>
        coordinator.submitOwnerPlan(
          "exec-1",
          shapeId,
          directorPlan([
            taskNode("ta", { dependsOn: ["tb"] }),
            taskNode("tb", { dependsOn: ["ta"] })
          ]),
          shapeInitiation.sequence
        ),
      (error) =>
        error instanceof DomainValidationError &&
        /task dependency cycle detected/.test(error.message)
    );

    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", shapeId, plan, shapeInitiation.sequence + 1),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === shapeInitiation.sequence &&
        /stale journal sequence/.test(error.message)
    );
    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", shapeId, plan, 1.5),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /expectedSequence must be a non-negative integer/.test(error.message)
    );
  } finally {
    await disposeFixture(fixture);
  }
});

test("acceptOwnerPlanRevision", async () => {
  const fixture = await createFixture("revision");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-revision";
    const draftOnlyId = "fabric-revision-draft";
    seedRunDraft(store, fixture, runId);
    seedRunDraft(store, fixture, draftOnlyId);
    const agentHost = new ScriptedAgentHost([directorPlanResponse([taskNode("t1")])]);
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", runId, 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /no execution is active for this coordinator/.test(error.message)
    );

    coordinator.startExecution("exec-1");

    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", "  ", 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /run id must be a non-empty string/.test(error.message)
    );
    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", "missing-run", 0),
      (error) =>
        error instanceof FactoryStoreError &&
        /unknown run "missing-run"/.test(error.message)
    );
    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", draftOnlyId, 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /run "fabric-revision-draft" has no created planning configuration/.test(error.message)
    );

    const initiation = coordinator.initiatePlanning("exec-1", runId, "plan-first", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-1",
      runId,
      directorPlan([taskNode("t1"), taskNode("t2")]),
      initiation.sequence
    );

    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", runId, submission.sequence),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /no plan revision is pending for run "fabric-revision"/.test(error.message)
    );

    const revisedT1 = taskNode("t1", { instruction: "New instruction for a never-started task" });
    const addedTask = taskNode("tnew");
    store.append(
      runId,
      [{ kind: "replan_proposed", tasks: [revisedT1, addedTask] }],
      submission.sequence
    );
    assert.notEqual(store.state(runId).replanProposal, null);

    const acceptance = coordinator.acceptOwnerPlanRevision("exec-1", runId, store.sequence(runId));
    assert.deepEqual(acceptance, {
      runId,
      executionId: "exec-1",
      acceptedTaskIds: ["t1", "tnew"],
      sequence: store.sequence(runId)
    });
    assert.ok(acceptance.sequence > submission.sequence);
    const revised = store.state(runId);
    assert.equal(revised.replanProposal, null);
    assert.equal(revised.tasks.t1.node.instruction, "New instruction for a never-started task");
    assert.equal(revised.tasks.tnew.status, "queued");
    assert.equal(revised.tasks.tnew.attemptCount, 0);

    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", runId, acceptance.sequence),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /no plan revision is pending for run "fabric-revision"/.test(error.message)
    );

    const revisedT2 = taskNode("t2", { title: "Rewritten t2" });
    const addedTask2 = taskNode("tnew2");
    store.append(
      runId,
      [{ kind: "replan_proposed", tasks: [revisedT2, addedTask2] }],
      acceptance.sequence
    );

    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", runId, acceptance.sequence),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === acceptance.sequence + 1 &&
        /stale journal sequence/.test(error.message)
    );
    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", runId, store.sequence(runId) + 0.5),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /expectedSequence must be a non-negative integer/.test(error.message)
    );
  } finally {
    await disposeFixture(fixture);
  }
});

test("runStep", async () => {
  const fixture = await createFixture("step");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-step";
    seedRunDraft(store, fixture, runId);
    gate.registerCommand({
      id: UNIT_TESTS.id,
      description: UNIT_TESTS.description,
      argv: UNIT_TESTS.argv,
      timeoutMs: UNIT_TESTS.timeoutMs
    });
    const finding = "the module does not handle empty input";
    const agentHost = new SteppingAgentHost("t1", [
      "worker attempt 1 response",
      JSON.stringify({ role: "judge", verdict: "reject", findings: [finding] }),
      "worker attempt 2 response",
      JSON.stringify({ role: "judge", verdict: "accept", findings: [] })
    ]);
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    coordinator.startExecution("exec-step");
    const initiation = coordinator.initiatePlanning("exec-step", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-step",
      runId,
      directorPlan([taskNode("t1")]),
      initiation.sequence
    );
    assert.deepEqual(submission.taskIds, ["t1"]);
    assert.equal(store.state(runId).tasks.t1.status, "queued");

    const first = await coordinator.runStep("exec-step", runId, "t1", store.sequence(runId));
    assert.equal(first.runId, runId);
    assert.equal(first.taskId, "t1");
    assert.equal(first.attemptId, "t1#1");
    assert.equal(first.attemptNo, 1);
    assert.equal(first.phase, "judge_reviewed");
    assert.equal(first.taskStatus, "queued");

    const afterFirst = store.state(runId);
    const firstCandidate = afterFirst.candidates["t1#1"];
    assert.ok(firstCandidate !== undefined);
    assert.deepEqual(firstCandidate.files, ["src/t1/artifact-1.txt"]);
    const sealedRevision = (await git(workspace.repositoryPath, [
      "rev-parse",
      "--verify",
      `${firstCandidate.revision}^{commit}`
    ])).trim();
    assert.ok(sealedRevision.length > 0);
    assert.deepEqual(
      afterFirst.evidence.filter((record) => record.attemptId === "t1#1"),
      [
        {
          taskId: "t1",
          attemptId: "t1#1",
          checkId: "unit-tests",
          revision: firstCandidate.revision,
          outcome: "passed"
        }
      ]
    );
    assert.equal(afterFirst.reviews["t1#1"].verdict, "reject");
    assert.deepEqual(afterFirst.reviews["t1#1"].findings, [finding]);
    assert.equal(afterFirst.tasks.t1.status, "queued");
    assert.equal(afterFirst.tasks.t1.currentAttemptId, null);

    const second = await coordinator.runStep("exec-step", runId, "t1", store.sequence(runId));
    assert.equal(second.attemptId, "t1#2");
    assert.equal(second.attemptNo, 2);
    assert.equal(second.phase, "integration_ready");
    assert.equal(second.taskStatus, "in_progress");

    assert.equal(agentHost.workerCalls.length, 2);
    assert.equal(agentHost.judgeCalls.length, 2);
    const retryPrompt = agentHost.workerCalls[1].prompt;
    assert.match(retryPrompt, /Rejection feedback from earlier attempts/);
    assert.ok(retryPrompt.includes('attempt "t1#1"'));
    assert.ok(retryPrompt.includes(finding));
    assert.ok(agentHost.judgeCalls[1].prompt.includes("Sealed candidate files"));

    const afterSecond = store.state(runId);
    const secondCandidate = afterSecond.candidates["t1#2"];
    assert.ok(secondCandidate !== undefined);
    assert.notEqual(secondCandidate.revision, firstCandidate.revision);
    assert.ok(
      afterSecond.evidence.some(
        (record) =>
          record.attemptId === "t1#2" &&
          record.checkId === "unit-tests" &&
          record.revision === secondCandidate.revision &&
          record.outcome === "passed"
      )
    );
    assert.equal(afterSecond.reviews["t1#2"].verdict, "accept");
    assert.equal(afterSecond.tasks.t1.status, "in_progress");
    assert.equal(afterSecond.tasks.t1.currentAttemptId, "t1#2");

    assert.deepEqual(
      store.listReservations(runId).map((record) => [record.attemptId, record.status]),
      [
        ["t1#1", "settled"],
        ["t1#2", "settled"]
      ]
    );
  } finally {
    await disposeFixture(fixture);
  }
});

const MANUAL_PROOF = {
  id: "manual-proof",
  description: "Owner inspects the sealed artifact manually",
  kind: "manual"
};

function registerUnitTests(gate) {
  gate.registerCommand({
    id: UNIT_TESTS.id,
    description: UNIT_TESTS.description,
    argv: UNIT_TESTS.argv,
    timeoutMs: UNIT_TESTS.timeoutMs
  });
}

class CompletingAgentHost {
  constructor() {
    this.calls = [];
    this.disposed = false;
    this.artifactCount = 0;
  }

  async runTurn(request) {
    if (this.disposed) {
      throw new Error("the scripted agent-turn host is disposed");
    }
    this.calls.push(request);
    if (request.role === "worker") {
      this.artifactCount += 1;
      const scope = request.writeScope[0].replace(/[\\/]+$/g, "");
      const directory = join(request.worktreePath, ...scope.split("/"));
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `artifact-${this.artifactCount}.txt`),
        `worker artifact ${this.artifactCount}\n`
      );
    }
    const response =
      request.role === "judge"
        ? JSON.stringify({ role: "judge", verdict: "accept", findings: [] })
        : `worker response ${this.artifactCount}`;
    return { role: request.role, turnSessionId: null, response, usage: { inputTokens: 120, outputTokens: 80 } };
  }

  async dispose() {
    this.disposed = true;
  }
}

const JUDGE_ACCEPT = JSON.stringify({ role: "judge", verdict: "accept", findings: [] });

test("runContinuousBoundedStepLimit", async () => {
  const fixture = await createFixture("continuous-bound");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-continuous-bound";
    seedRunDraft(store, fixture, runId);
    registerUnitTests(gate);
    const agentHost = new CompletingAgentHost();
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    coordinator.startExecution("exec-continuous");
    const initiation = coordinator.initiatePlanning("exec-continuous", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-continuous",
      runId,
      directorPlan([taskNode("t1"), taskNode("t2"), taskNode("t3")]),
      initiation.sequence
    );
    assert.deepEqual(submission.taskIds, ["t1", "t2", "t3"]);

    const result = await coordinator.runContinuous("exec-continuous", runId, 2);
    assert.equal(result.runId, runId);
    assert.equal(result.executionId, "exec-continuous");
    assert.equal(result.stopReason, "bound_reached");
    assert.equal(result.detail, null);
    assert.equal(result.stoppedTaskId, null);
    assert.equal(result.stepsExecuted, 2);
    assert.deepEqual(result.steps.map((step) => step.taskId), ["t1", "t2"]);
    assert.deepEqual(result.steps.map((step) => step.phase), ["integration_ready", "integration_ready"]);
    assert.equal(result.sequence, store.sequence(runId));

    const state = store.state(runId);
    assert.equal(state.tasks.t1.status, "integrated");
    assert.equal(state.tasks.t2.status, "integrated");
    assert.equal(state.tasks.t3.status, "queued");
    assert.ok((await workspace.resultRevision()) !== null);
    assert.equal(agentHost.calls.length, 4);

    await assert.rejects(
      () => coordinator.runContinuous("exec-continuous", runId, 0),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /step bound must be a positive integer/.test(error.message)
    );
    await assert.rejects(
      () => coordinator.runContinuous("exec-continuous", runId, 1.5),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /step bound must be a positive integer/.test(error.message)
    );
  } finally {
    await disposeFixture(fixture);
  }
});

test("pauseResumeStopControl", async () => {
  const fixture = await createFixture("control");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-control";
    seedRunDraft(store, fixture, runId);
    registerUnitTests(gate);
    const agentHost = new SteppingAgentHost("t1", ["worker response for the control run", JUDGE_ACCEPT]);
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    assert.throws(
      () => coordinator.requestControl("exec-control", "pause"),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /no execution is active for this coordinator/.test(error.message)
    );

    coordinator.startExecution("exec-control");
    const initiation = coordinator.initiatePlanning("exec-control", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-control",
      runId,
      directorPlan([taskNode("t1")]),
      initiation.sequence
    );

    assert.throws(
      () => coordinator.requestControl("exec-control-foreign", "pause"),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /execution "exec-control-foreign" does not match the active execution "exec-control"/.test(error.message)
    );
    assert.throws(
      () => coordinator.requestControl("exec-control", "resume-early"),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /unknown execution control request "resume-early"/.test(error.message)
    );

    const paused = coordinator.requestControl("exec-control", "pause");
    assert.equal(paused.executionId, "exec-control");

    await assert.rejects(
      () => coordinator.runStep("exec-control", runId, "t1", store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /execution "exec-control" is pause; a new step cannot start at this boundary/.test(error.message)
    );

    coordinator.requestControl("exec-control", "resume");

    await assert.rejects(
      () => coordinator.runStep("exec-control", runId, "t1", initiation.sequence),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === submission.sequence &&
        /stale journal sequence/.test(error.message)
    );

    const step = await coordinator.runStep("exec-control", runId, "t1", store.sequence(runId));
    assert.equal(step.attemptId, "t1#1");
    assert.equal(step.phase, "integration_ready");
    assert.equal(step.taskStatus, "in_progress");

    coordinator.requestControl("exec-control", "stop");

    await assert.rejects(
      () => coordinator.runStep("exec-control", runId, null, store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /execution "exec-control" is stop; a new step cannot start at this boundary/.test(error.message)
    );
  } finally {
    await disposeFixture(fixture);
  }
});

test("manualProofHoldsAcceptance", async () => {
  const fixture = await createFixture("hold");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-acceptance-hold";
    store.createRunDraft({
      id: runId,
      name: `Fabric ${runId}`,
      objective: "Prove the manual acceptance hold behavior",
      totalTokenBudget: 100000,
      maxSteps: 20,
      workspaceRoot: join(fixture.root, "private"),
      repositoryPath: fixture.workspace.repositoryPath,
      resultRef: RESULT_REF,
      roles: BASE_ROLES,
      checks: [UNIT_TESTS, MANUAL_PROOF]
    });
    registerUnitTests(gate);
    const agentHost = new SteppingAgentHost("t1", ["worker response for the held task", JUDGE_ACCEPT]);
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    coordinator.startExecution("exec-hold");
    const initiation = coordinator.initiatePlanning("exec-hold", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-hold",
      runId,
      directorPlan([taskNode("t1", { checkIds: ["unit-tests", "manual-proof"] })]),
      initiation.sequence
    );
    assert.deepEqual(submission.taskIds, ["t1"]);

    const held = await coordinator.runContinuous("exec-hold", runId);
    assert.equal(held.runId, runId);
    assert.equal(held.executionId, "exec-hold");
    assert.equal(held.stopReason, "acceptance_hold");
    assert.equal(held.stepsExecuted, 1);
    assert.equal(held.stoppedTaskId, "t1");
    assert.equal(held.steps[0].attemptId, "t1#1");
    assert.equal(held.steps[0].phase, "acceptance_hold");
    assert.equal(held.steps[0].taskStatus, "in_progress");
    assert.equal(held.sequence, store.sequence(runId));

    assert.equal(coordinator.acceptancePhase(runId, "t1"), "acceptance_hold");
    assert.notEqual(coordinator.acceptancePhase(runId, "t1"), "integration_ready");

    const state = store.state(runId);
    assert.equal(state.tasks.t1.status, "in_progress");
    assert.ok(
      state.evidence.some(
        (record) =>
          record.attemptId === "t1#1" &&
          record.checkId === "unit-tests" &&
          record.outcome === "passed"
      )
    );
    assert.equal(state.reviews["t1#1"].verdict, "accept");
    assert.equal(coordinator.pendingIntegration(runId, "t1"), null);

    const acceptance = coordinator.recordOwnerAcceptance("exec-hold", runId, "t1", store.sequence(runId));
    assert.equal(acceptance.attemptId, "t1#1");
    assert.equal(acceptance.revision, state.candidates["t1#1"].revision);
    assert.equal(coordinator.acceptancePhase(runId, "t1"), "integration_ready");
    assert.notEqual(coordinator.pendingIntegration(runId, "t1"), null);

    const resumed = await coordinator.runContinuous("exec-hold", runId);
    assert.equal(resumed.stopReason, "completed");
    assert.equal(resumed.stepsExecuted, 0);
    assert.equal(store.state(runId).tasks.t1.status, "integrated");
    assert.ok((await workspace.resultRevision()) !== null);
  } finally {
    await disposeFixture(fixture);
  }
});

const ZERO_PREVIOUS_REVISION = "0".repeat(40);

class ObservedPromotionWorkspace {
  constructor(inner, runId, store) {
    this.inner = inner;
    this.runId = runId;
    this.store = store;
    this.promotions = [];
  }

  get repositoryPath() {
    return this.inner.repositoryPath;
  }

  get resultRef() {
    return this.inner.resultRef;
  }

  get sourceRevision() {
    return this.inner.sourceRevision;
  }

  async resultRevision() {
    return this.inner.resultRevision();
  }

  async beginAttempt(taskId, attemptId) {
    return this.inner.beginAttempt(taskId, attemptId);
  }

  async sealAttempt(attempt, writeScope) {
    return this.inner.sealAttempt(attempt, writeScope);
  }

  async prepareIntegration(candidateRevision) {
    return this.inner.prepareIntegration(candidateRevision);
  }

  async promote(revision, expectedPreviousRevision, evidence) {
    this.promotions.push({
      revision,
      expectedPreviousRevision,
      evidence,
      pendingIntents: this.store.listPendingIntents(this.runId)
    });
    return this.inner.promote(revision, expectedPreviousRevision, evidence);
  }
}

test("durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas", async () => {
  const fixture = await createFixture("durable-intent");
  try {
    const { store, workspace, gate, source } = fixture;
    const runId = "fabric-durable-intent";
    seedRunDraft(store, fixture, runId);
    registerUnitTests(gate);
    const agentHost = new CompletingAgentHost();
    const observedWorkspace = new ObservedPromotionWorkspace(workspace, runId, store);
    const coordinator = new FactoryCoordinator(store, observedWorkspace, gate, agentHost);

    coordinator.startExecution("exec-intent");
    const initiation = coordinator.initiatePlanning("exec-intent", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-intent",
      runId,
      directorPlan([taskNode("t1")]),
      initiation.sequence
    );
    assert.deepEqual(submission.taskIds, ["t1"]);

    await assert.rejects(
      () => coordinator.integrateStep("exec-intent", runId, "t1", store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError && /is not integration-ready/.test(error.message)
    );
    assert.deepEqual(store.listPendingIntents(runId), []);
    assert.equal(await workspace.resultRevision(), null);

    const step = await coordinator.runStep("exec-intent", runId, "t1", store.sequence(runId));
    assert.equal(step.phase, "integration_ready");
    assert.equal(step.taskStatus, "in_progress");

    const stateAfterStep = store.state(runId);
    const candidateRevision = stateAfterStep.candidates["t1#1"].revision;
    assert.deepEqual(store.listPendingIntents(runId), []);
    assert.equal(await workspace.resultRevision(), null);

    const integrated = await coordinator.integrateStep("exec-intent", runId, "t1", store.sequence(runId));
    assert.equal(integrated.runId, runId);
    assert.equal(integrated.executionId, "exec-intent");
    assert.equal(integrated.taskId, "t1");
    assert.equal(integrated.attemptId, "t1#1");
    assert.equal(integrated.previousRevision, ZERO_PREVIOUS_REVISION);
    assert.equal(integrated.targetRevision, candidateRevision);
    assert.equal(integrated.observedRevision, candidateRevision);
    assert.equal(integrated.sequence, store.sequence(runId));
    assert.equal(await workspace.resultRevision(), candidateRevision);

    assert.equal(observedWorkspace.promotions.length, 1);
    const promotion = observedWorkspace.promotions[0];
    assert.equal(promotion.revision, candidateRevision);
    assert.equal(promotion.expectedPreviousRevision, null);
    assert.deepEqual(promotion.pendingIntents, [
      {
        taskId: "t1",
        attemptId: "t1#1",
        candidateRevision,
        previousRevision: ZERO_PREVIOUS_REVISION,
        observedRevision: null
      }
    ]);
    assert.deepEqual(
      promotion.evidence,
      stateAfterStep.evidence.filter(
        (record) => record.attemptId === "t1#1" && record.outcome === "passed"
      )
    );

    assert.deepEqual(store.listPendingIntents(runId), []);
    const finalState = store.state(runId);
    assert.equal(finalState.tasks.t1.status, "integrated");
    assert.deepEqual(finalState.intents, {});

    const secondAttempt = await workspace.beginAttempt("t2", "t2#1");
    const secondScopeDirectory = join(secondAttempt.worktreePath, "src", "t2");
    await mkdir(secondScopeDirectory, { recursive: true });
    await writeFile(join(secondScopeDirectory, "artifact.txt"), "second candidate\n");
    const secondCandidate = await workspace.sealAttempt(secondAttempt, ["src/t2/"]);
    assert.notEqual(secondCandidate.revision, candidateRevision);

    const staleEvidence = [
      { taskId: "t1", attemptId: "t1#1", checkId: "unit-tests", revision: candidateRevision, outcome: "passed" }
    ];
    await assert.rejects(
      () => workspace.promote(secondCandidate.revision, source.revision, []),
      (error) => error instanceof GitWorkspaceError && /promotion of .* failed/.test(error.message)
    );
    await assert.rejects(
      () => workspace.promote(secondCandidate.revision, null, staleEvidence),
      (error) => error instanceof GitWorkspaceError && /is bound to/.test(error.message)
    );
    assert.equal(await workspace.resultRevision(), candidateRevision);

    const promoted = await workspace.promote(secondCandidate.revision, candidateRevision, []);
    assert.equal(promoted, secondCandidate.revision);
    assert.equal(await workspace.resultRevision(), secondCandidate.revision);
  } finally {
    await disposeFixture(fixture);
  }
});

test("integrationIntentFencesDispatchAndReconcilesObservedRef", async () => {
  const fixture = await createFixture("intent-reconcile");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-intent-reconcile";
    seedRunDraft(store, fixture, runId);
    registerUnitTests(gate);
    const agentHost = new CompletingAgentHost();
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    coordinator.startExecution("exec-reconcile");
    const initiation = coordinator.initiatePlanning("exec-reconcile", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-reconcile",
      runId,
      directorPlan([taskNode("t1"), taskNode("t2", { dependsOn: ["t1"] })]),
      initiation.sequence
    );
    assert.deepEqual(submission.taskIds, ["t1", "t2"]);

    const step = await coordinator.runStep("exec-reconcile", runId, "t1", store.sequence(runId));
    assert.equal(step.phase, "integration_ready");
    assert.equal(step.taskStatus, "in_progress");
    const candidateRevision = store.state(runId).candidates["t1#1"].revision;

    store.recordIntegrationIntent(
      runId,
      { taskId: "t1", attemptId: "t1#1", candidateRevision, previousRevision: ZERO_PREVIOUS_REVISION },
      store.sequence(runId)
    );
    assert.equal(store.state(runId).tasks.t1.status, "integrating");
    const pending = store.listPendingIntents(runId);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].observedRevision, null);

    await assert.rejects(
      () => coordinator.integrateStep("exec-reconcile", runId, "t1", store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /an integration intent is pending for run "fabric-intent-reconcile" until it is reconciled/.test(
          error.message
        )
    );
    await assert.rejects(
      () => coordinator.runStep("exec-reconcile", runId, null, store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError && /an integration intent is pending/.test(error.message)
    );
    const blocked = await coordinator.runContinuous("exec-reconcile", runId);
    assert.equal(blocked.stopReason, "blocked");
    assert.match(blocked.detail, /integration intent is pending until it is reconciled/);
    assert.equal(blocked.stoppedTaskId, null);

    store.observeIntegrationRef(runId, "t1", ZERO_PREVIOUS_REVISION);
    assert.equal(store.reconcileIntegration(runId, "t1"), "held");
    assert.equal(store.state(runId).tasks.t1.status, "integrating");
    assert.equal(store.listPendingIntents(runId).length, 1);

    store.observeIntegrationRef(runId, "t1", "e".repeat(40));
    assert.throws(
      () => store.reconcileIntegration(runId, "t1"),
      (error) =>
        error instanceof FactoryStoreError && /unexpected observed revision/.test(error.message)
    );

    store.observeIntegrationRef(runId, "t1", candidateRevision);
    assert.equal(store.reconcileIntegration(runId, "t1"), "integrated");
    assert.deepEqual(store.listPendingIntents(runId), []);
    const reconciled = store.state(runId);
    assert.equal(reconciled.tasks.t1.status, "integrated");
    assert.equal(reconciled.tasks.t1.lastAttemptId, "t1#1");
    assert.deepEqual(reconciled.intents, {});
    assert.equal(await workspace.resultRevision(), null);
  } finally {
    await disposeFixture(fixture);
  }
});

test("unavailableVerificationStopsContinuousRunAndHoldsAcceptance", async () => {
  const fixture = await createFixture("unavailable");
  try {
    const { store, workspace, gate } = fixture;
    const runId = "fabric-unavailable";
    const missingCheck = {
      id: "missing-check",
      description: "Check bound to an absolute executable path that does not exist",
      kind: "command",
      argv: [join(fixture.root, "absent-gate-executable.bin")],
      timeoutMs: 60000
    };
    store.createRunDraft({
      id: runId,
      name: `Fabric ${runId}`,
      objective: "Prove the unavailable verification stop behavior",
      totalTokenBudget: 100000,
      maxSteps: 20,
      workspaceRoot: join(fixture.root, "private"),
      repositoryPath: fixture.workspace.repositoryPath,
      resultRef: RESULT_REF,
      roles: BASE_ROLES,
      checks: [UNIT_TESTS, missingCheck]
    });
    registerUnitTests(gate);
    gate.registerCommand({
      id: missingCheck.id,
      description: missingCheck.description,
      argv: missingCheck.argv,
      timeoutMs: missingCheck.timeoutMs
    });
    const agentHost = new SteppingAgentHost("t1", ["worker response for the unavailable verification run"]);
    const coordinator = new FactoryCoordinator(store, workspace, gate, agentHost);

    coordinator.startExecution("exec-unavailable");
    const initiation = coordinator.initiatePlanning("exec-unavailable", runId, "strict-plan", 0);
    const submission = coordinator.submitOwnerPlan(
      "exec-unavailable",
      runId,
      directorPlan([taskNode("t1", { checkIds: ["unit-tests", "missing-check"] })]),
      initiation.sequence
    );
    assert.deepEqual(submission.taskIds, ["t1"]);

    const result = await coordinator.runContinuous("exec-unavailable", runId);
    assert.equal(result.runId, runId);
    assert.equal(result.executionId, "exec-unavailable");
    assert.equal(result.stopReason, "unavailable_verification");
    assert.equal(result.stoppedTaskId, "t1");
    assert.equal(result.stepsExecuted, 1);
    assert.equal(result.steps[0].attemptId, "t1#1");
    assert.equal(result.steps[0].phase, "gate_run");
    assert.equal(result.steps[0].taskStatus, "in_progress");
    assert.equal(result.sequence, store.sequence(runId));

    assert.equal(agentHost.workerCalls.length, 1);
    assert.equal(agentHost.judgeCalls.length, 0);

    const state = store.state(runId);
    assert.equal(state.tasks.t1.status, "in_progress");
    assert.equal(state.tasks.t1.currentAttemptId, "t1#1");
    assert.ok(state.candidates["t1#1"] !== undefined);
    assert.deepEqual(
      state.evidence.filter((record) => record.attemptId === "t1#1"),
      [
        {
          taskId: "t1",
          attemptId: "t1#1",
          checkId: "unit-tests",
          revision: state.candidates["t1#1"].revision,
          outcome: "passed"
        },
        {
          taskId: "t1",
          attemptId: "t1#1",
          checkId: "missing-check",
          revision: state.candidates["t1#1"].revision,
          outcome: "unavailable"
        }
      ]
    );
    assert.equal(state.reviews["t1#1"], undefined);
    assert.equal(coordinator.acceptancePhase(runId, "t1"), "gate_run");
    assert.notEqual(coordinator.acceptancePhase(runId, "t1"), "integration_ready");
    assert.equal(coordinator.pendingIntegration(runId, "t1"), null);
    assert.equal(await workspace.resultRevision(), null);
    assert.deepEqual(
      store.listReservations(runId).map((record) => [record.attemptId, record.status]),
      [["t1#1", "settled"]]
    );

    const blocked = await coordinator.runContinuous("exec-unavailable", runId);
    assert.equal(blocked.stopReason, "blocked");
    assert.equal(blocked.stoppedTaskId, "t1");
    assert.equal(blocked.stepsExecuted, 0);
    assert.match(blocked.detail, /task "t1" is "in_progress" and unsettled/);

    assert.throws(
      () => coordinator.recordOwnerAcceptance("exec-unavailable", runId, "t1", store.sequence(runId)),
      (error) =>
        error instanceof FactoryStoreError &&
        /evidence for check "missing-check" on attempt "t1#1" is "unavailable" and blocks acceptance/.test(
          error.message
        )
    );
    assert.equal(await workspace.resultRevision(), null);
  } finally {
    await disposeFixture(fixture);
  }
});