import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildSync } from "esbuild";

const moduleRequire = createRequire(import.meta.url);

const electronStubPlugin = {
  name: "electron-stub",
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({
      path: "electron",
      namespace: "kripl-electron-stub"
    }));
    build.onLoad({ filter: /.*/, namespace: "kripl-electron-stub" }, () => ({
      contents: "module.exports = { dialog: {} };",
      loader: "js"
    }));
  }
};

const compiled = buildSync({
  stdin: {
    contents: `
      export { FactoryHostService } from "../src/main/factory-host/factory-host-service";
      export {
        FactoryExecutionController,
        FactoryExecutionControlError,
        FactoryUnconfirmedTerminationError
      } from "../src/main/factory-host/execution-control";
      export { FactoryStartupRecovery, FactoryStartupRecoveryError } from "../src/main/factory-host/startup-recovery";
      export {
        FactorySqliteStore,
        GitWorkspaceHost,
        FactoryCoordinator,
        GateRunner
      } from "@kripl/factory-runtime";
      export { UnconfirmedTerminationError } from "@kripl/pi-adapter";
    `,
    resolveDir: fileURLToPath(new URL("../test", import.meta.url)),
    loader: "ts"
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  plugins: [electronStubPlugin],
  write: false,
  logLevel: "silent"
}).outputFiles[0].text;

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

function requireFactoryModule(specifier) {
  if (specifier.startsWith("@kripl/")) {
    const name = specifier.slice("@kripl/".length);
    return moduleRequire(join(repoRoot, "packages", name, "dist", "index.js"));
  }
  return moduleRequire(specifier);
}

const factoryHostModule = { exports: {} };
new Function("require", "module", "exports", compiled)(requireFactoryModule, factoryHostModule, factoryHostModule.exports);
const {
  FactoryHostService,
  FactoryExecutionController,
  FactoryStartupRecovery,
  UnconfirmedTerminationError,
  FactorySqliteStore,
  GitWorkspaceHost,
  FactoryCoordinator,
  GateRunner
} = factoryHostModule.exports;

const execFileAsync = promisify(execFile);

const RESULT_REF = "refs/heads/kripl/factory-result";
const BASE_ROLES = [
  { role: "worker", modelId: "local-model", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 },
  { role: "judge", modelId: "local-model", maxTokensPerTurn: 4000, maxAttempts: 2, timeoutMs: 60000 }
];
const STUB_DIALOGS = {
  pickExecutable: async () => null,
  confirmInvocation: async () => false,
  confirmHandoff: async () => false
};

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout;
}

async function createSourceRepository(root) {
  const repositoryPath = join(root, "source");
  await mkdir(repositoryPath, { recursive: true });
  await git(repositoryPath, ["init", "--initial-branch=main"]);
  await git(repositoryPath, ["config", "user.name", "Walkthrough Test"]);
  await git(repositoryPath, ["config", "user.email", "walkthrough@kripl.local"]);
  await git(repositoryPath, ["config", "core.autocrlf", "false"]);
  await writeFile(join(repositoryPath, "seed.txt"), "seed\n", "utf8");
  await git(repositoryPath, ["add", "seed.txt"]);
  await git(repositoryPath, ["commit", "-m", "seed"]);
  const revision = (await git(repositoryPath, ["rev-parse", "HEAD"])).trim();
  return { repositoryPath, revision };
}

async function createFixture(suffix) {
  const root = await mkdtemp(join(tmpdir(), `kripl-walkthrough-${suffix}-`));
  const source = await createSourceRepository(root);
  const privateRoot = join(root, "private");
  const workspace = await GitWorkspaceHost.create({
    sourcePath: source.repositoryPath,
    privateRoot,
    resultRef: RESULT_REF
  });
  const databasePath = join(root, "factory.db");
  const store = new FactorySqliteStore(databasePath);
  return { root, source, privateRoot, workspace, store, databasePath };
}

async function disposeFixture(fixture) {
  fixture.store.close();
  await rm(fixture.root, { recursive: true, force: true });
}

function createService(fixture) {
  return new FactoryHostService({
    databasePath: fixture.databasePath,
    agentDir: join(fixture.root, "agent"),
    endpoint: "http://127.0.0.1:9/v1",
    modelId: "local-model",
    terminationTimeoutMs: 500,
    nativeDialogs: STUB_DIALOGS
  });
}

function taskNode(id, scope) {
  return {
    id,
    title: `Task ${id}`,
    instruction: `Implement ${id}`,
    writeScope: [scope],
    dependsOn: [],
    checkIds: [],
    maxAttempts: 2
  };
}

class DeterministicAgentTurnHost {
  constructor() {
    this.calls = [];
  }

  async runTurn(request) {
    this.calls.push({
      role: request.role,
      worktreePath: request.worktreePath,
      writeScope: [...request.writeScope]
    });
    if (request.role === "worker") {
      await writeFile(join(request.worktreePath, "output.txt"), "deterministic worker output\n", "utf8");
    }
    const response =
      request.role === "judge"
        ? JSON.stringify({ role: "judge", verdict: "accept", findings: [] })
        : "deterministic worker response";
    return {
      role: request.role,
      turnSessionId: null,
      response,
      usage: { inputTokens: 7, outputTokens: 5 }
    };
  }

  async dispose() {}
}

test(
  "criterion-19: fenced execution control fences stale ids, holds pause and stop to task boundaries and quarantines unconfirmed termination",
  async () => {
    const terminationCalls = [];
    const controller = new FactoryExecutionController({
      termination: {
        terminate: async (target) => {
          terminationCalls.push({ ...target });
        }
      },
      terminationTimeoutMs: 500
    });
    const ref = controller.startExecution("run-control-19");
    const staleRef = { runId: "run-control-19", executionId: "00000000-0000-0000-0000-000000000000" };
    await assert.rejects(() => controller.requestControl(staleRef, "pause"), /does not match the active execution/);
    await assert.rejects(() => controller.requestControl(staleRef, "stop"), /does not match the active execution/);
    assert.throws(() => controller.beginAttempt(staleRef), /does not match the active execution/);

    controller.beginAttempt(ref);
    controller.beginAttempt(ref);
    const pending = await controller.requestControl(ref, "pause");
    assert.equal(pending.state, "running");
    assert.equal(pending.pendingControl, "pause");
    assert.equal(pending.activeAttempts, 2);
    assert.equal(pending.lockRetained, true);
    assert.equal(terminationCalls.length, 0);

    await controller.endAttempt(ref);
    const mid = controller.snapshot(ref);
    assert.equal(mid.state, "running");
    assert.equal(mid.pendingControl, "pause");
    assert.equal(mid.activeAttempts, 1);
    assert.equal(terminationCalls.length, 0);

    await controller.endAttempt(ref);
    const paused = controller.snapshot(ref);
    assert.equal(paused.state, "paused");
    assert.equal(paused.pendingControl, null);
    assert.equal(paused.activeAttempts, 0);
    assert.equal(paused.lockRetained, true);
    assert.equal(paused.quarantined, false);
    assert.equal(terminationCalls.length, 1);
    assert.deepEqual(terminationCalls[0], { runId: "run-control-19", executionId: ref.executionId });
    assert.throws(() => controller.startExecution("run-control-19"), /lock of run "run-control-19" is retained/);
    await assert.rejects(() => controller.requestControl(ref, "pause"), /already paused/);
    assert.throws(() => controller.beginAttempt(ref), /dispatch is not allowed/);

    const quarantineCalls = [];
    const quarantining = new FactoryExecutionController({
      termination: {
        terminate: async (target) => {
          quarantineCalls.push({ ...target });
          throw new UnconfirmedTerminationError("the worker process tree did not exit", 4242);
        }
      },
      terminationTimeoutMs: 500
    });
    const quarantineRef = quarantining.startExecution("run-quarantine-19");
    quarantining.beginAttempt(quarantineRef);
    const quarantinePending = await quarantining.requestControl(quarantineRef, "stop");
    assert.equal(quarantinePending.pendingControl, "stop");
    assert.equal(quarantinePending.state, "running");
    await assert.rejects(() => quarantining.endAttempt(quarantineRef), /unconfirmed/);
    const quarantineSnapshot = quarantining.snapshot(quarantineRef);
    assert.equal(quarantineSnapshot.quarantined, true);
    assert.equal(quarantineSnapshot.lockRetained, true);
    assert.match(quarantineSnapshot.terminationFailure, /did not exit/);
    assert.equal(quarantining.isQuarantined("run-quarantine-19"), true);
    assert.equal(quarantineCalls.length, 1);
    assert.deepEqual(quarantineCalls[0], { runId: "run-quarantine-19", executionId: quarantineRef.executionId });
    assert.throws(() => quarantining.startExecution("run-quarantine-19"), /quarantined/);
    await assert.rejects(() => quarantining.requestControl(quarantineRef, "pause"), /quarantined/);
    assert.throws(() => quarantining.beginAttempt(quarantineRef), /quarantined/);

    const fixture = await createFixture("control-19");
    const service = createService(fixture);
    try {
      fixture.store.createRunDraft({
        id: "run-host-19",
        name: "Fabric control-19",
        objective: "Prove fenced execution control semantics",
        totalTokenBudget: 100000,
        maxSteps: 20,
        workspaceRoot: fixture.privateRoot,
        repositoryPath: fixture.workspace.repositoryPath,
        resultRef: RESULT_REF,
        roles: BASE_ROLES,
        checks: []
      });
      const execution = await service.startExecution("run-host-19");
      assert.notEqual(execution.executionId, "");

      const staleExecution = {
        runId: "run-host-19",
        executionId: "00000000-0000-0000-0000-000000000000",
        expectedSequence: 0
      };
      await assert.rejects(() => service.control({ ...staleExecution, request: "pause" }), /does not match the active execution/);
      await assert.rejects(() => service.control({ ...staleExecution, request: "stop" }), /does not match the active execution/);
      await assert.rejects(() => service.endExecution("00000000-0000-0000-0000-000000000000"), /does not match the active execution/);

      const pausedExecution = await service.control({
        runId: "run-host-19",
        executionId: execution.executionId,
        expectedSequence: 0,
        request: "pause"
      });
      assert.equal(pausedExecution.state, "paused");
      assert.equal(pausedExecution.lockRetained, true);

      const stoppedExecution = await service.control({
        runId: "run-host-19",
        executionId: execution.executionId,
        expectedSequence: 0,
        request: "cancel"
      });
      assert.equal(stoppedExecution.state, "stopped");
      assert.equal(stoppedExecution.lockRetained, false);

      const restarted = await service.startExecution("run-host-19");
      assert.notEqual(restarted.executionId, execution.executionId);
      await service.endExecution(restarted.executionId);
      await assert.rejects(
        () => service.control({ runId: "run-host-19", executionId: execution.executionId, expectedSequence: 0, request: "pause" }),
        /no factory execution is active/
      );
    } finally {
      await service.dispose();
      await disposeFixture(fixture);
    }
  }
);

test(
  "criterion-20: startup recovery reports interrupted runs, reconciles worktrees and integration intents and refuses dispatch until reconciliation completes",
  async () => {
    const fixture = await createFixture("recovery-20");
    const runId = "run-recovery-20";
    const deterministic = new DeterministicAgentTurnHost();
    const service = createService(fixture);
    try {
      fixture.store.createRunDraft({
        id: runId,
        name: `Fabric ${runId}`,
        objective: "Prove startup recovery semantics",
        totalTokenBudget: 100000,
        maxSteps: 20,
        workspaceRoot: fixture.privateRoot,
        repositoryPath: fixture.workspace.repositoryPath,
        resultRef: RESULT_REF,
        roles: BASE_ROLES,
        checks: []
      });
      fixture.store.append(
        runId,
        [
          {
            kind: "run_created",
            config: {
              id: runId,
              name: `Fabric ${runId}`,
              objective: "Prove startup recovery semantics",
              totalTokenBudget: 100000,
              maxSteps: 20
            },
            roles: BASE_ROLES,
            checks: []
          },
          {
            kind: "tasks_added",
            tasks: [taskNode("task-a", "feature.txt"), taskNode("task-b", "output.txt")]
          }
        ],
        0
      );
      const attempt = await fixture.workspace.beginAttempt("task-a", "task-a#1");
      await writeFile(join(attempt.worktreePath, "feature.txt"), "worker feature\n", "utf8");
      const sealed = await fixture.workspace.sealAttempt(attempt, ["feature.txt"]);
      fixture.store.append(runId, [{ kind: "attempt_started", taskId: "task-a", attemptId: "task-a#1", attemptNo: 1 }], 2);
      fixture.store.append(
        runId,
        [{ kind: "candidate_sealed", taskId: "task-a", attemptId: "task-a#1", revision: sealed.revision, files: sealed.files }],
        3
      );
      fixture.store.reserveTokens(runId, "task-a", "task-a#1", 100);
      fixture.store.markReservationUncertain(runId, "task-a#1");
      fixture.store.markRunInterrupted(runId);
      fixture.store.recordIntegrationIntent(
        runId,
        {
          taskId: "task-a",
          attemptId: "task-a#1",
          candidateRevision: sealed.revision,
          previousRevision: "0".repeat(40)
        },
        4
      );

      const recoveryTerminations = [];
      const recovery = new FactoryStartupRecovery({
        store: fixture.store,
        termination: {
          terminate: async (target) => {
            recoveryTerminations.push({ ...target });
          }
        },
        terminationTimeoutMs: 500
      });
      const scan = await recovery.scan();
      assert.equal(scan.interruptedRuns.length, 1);
      const reported = scan.interruptedRuns[0];
      assert.equal(reported.runId, runId);
      assert.equal(reported.interrupted, true);
      assert.equal(reported.uncertainReservations.length, 1);
      assert.equal(reported.uncertainReservations[0].attemptId, "task-a#1");
      assert.equal(reported.uncertainReservations[0].status, "uncertain");

      const blocked = await recovery.recoverRun(runId);
      assert.equal(recoveryTerminations.length, 1);
      assert.equal(recoveryTerminations[0].runId, runId);
      assert.equal(blocked.termination.confirmed, true);
      assert.equal(blocked.termination.failure, null);
      assert.equal(blocked.complete, false);
      assert.equal(blocked.interruptedFlagCleared, false);
      assert.equal(blocked.uncertainReservations.length, 1);
      const inspected = blocked.worktrees.find((entry) => entry.attemptId === "task-a#1");
      assert.ok(inspected !== undefined);
      assert.equal(inspected.registered, true);
      assert.equal(inspected.present, true);
      assert.equal(blocked.intents.length, 1);
      assert.equal(blocked.intents[0].taskId, "task-a");
      assert.equal(blocked.intents[0].attemptId, "task-a#1");
      assert.equal(blocked.intents[0].outcome, "unresolved");
      assert.equal(blocked.intents[0].observedRevision, null);
      assert.ok(blocked.blockers.some((blocker) => /uncertain reservation/.test(blocker)));
      assert.ok(blocked.blockers.some((blocker) => /unreconciled/.test(blocker)));
      assert.equal(fixture.store.listRuns().find((entry) => entry.id === runId).interrupted, true);

      const hostScan = await service.scanInterruptedRuns();
      assert.equal(hostScan.interruptedRuns.length, 1);
      assert.equal(hostScan.interruptedRuns[0].runId, runId);
      const hostBlocked = await service.recoverRun(runId);
      assert.equal(hostBlocked.complete, false);
      assert.equal(hostBlocked.interruptedFlagCleared, false);

      const execution = await service.startExecution(runId);
      await assert.rejects(
        () =>
          service.step({
            runId,
            executionId: execution.executionId,
            expectedSequence: fixture.store.sequence(runId),
            taskId: "task-b"
          }),
        /flagged interrupted and requires explicit host recovery before new work/
      );

      const gate = await GateRunner.create({
        repositoryPath: fixture.workspace.repositoryPath,
        inspectionRoot: join(fixture.root, "inspection")
      });
      const coordinator = new FactoryCoordinator(fixture.store, fixture.workspace, gate, deterministic);
      coordinator.startExecution("exec-20");
      await assert.rejects(
        () => coordinator.runStep("exec-20", runId, "task-b", fixture.store.sequence(runId)),
        /flagged interrupted and requires explicit host recovery before new work/
      );
      assert.equal(deterministic.calls.length, 0);

      fixture.store.reconcileReservation(runId, "task-a#1", 42);
      await fixture.workspace.promote(sealed.revision, null);

      const hostRecovered = await service.recoverRun(runId);
      assert.equal(hostRecovered.complete, true);
      assert.equal(hostRecovered.interruptedFlagCleared, true);
      assert.equal(hostRecovered.uncertainReservations.length, 0);
      assert.equal(hostRecovered.intents.length, 1);
      assert.equal(hostRecovered.intents[0].outcome, "integrated");
      assert.equal(hostRecovered.intents[0].observedRevision, sealed.revision);
      assert.deepEqual(hostRecovered.blockers, []);
      assert.equal(fixture.store.listRuns().find((entry) => entry.id === runId).interrupted, false);

      const step = await coordinator.runStep("exec-20", runId, "task-b", fixture.store.sequence(runId));
      assert.equal(step.taskId, "task-b");
      assert.equal(step.attemptId, "task-b#1");
      assert.equal(step.phase, "integration_ready");
      assert.equal(step.taskStatus, "in_progress");
      assert.deepEqual(deterministic.calls.map((call) => call.role), ["worker", "judge"]);
      assert.deepEqual(deterministic.calls[0].writeScope, ["output.txt"]);
      assert.ok(deterministic.calls[0].worktreePath.includes("task-b-1"));
    } finally {
      await service.dispose();
      await disposeFixture(fixture);
    }
  }
);