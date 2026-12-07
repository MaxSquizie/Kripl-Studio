import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
        reconfigureAdmission,
        runAdmitted,
        sharedAdmissionScheduler
      } from "../src/main/admission";
      export {
        runFactoryInferenceTurn,
        factoryAdmissionSnapshot
      } from "../src/main/factory-execution";
      export {
        FactorySqliteStore,
        GitWorkspaceHost,
        FactoryCoordinator,
        GateRunner
      } from "@kripl/factory-runtime";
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
  reconfigureAdmission,
  runAdmitted,
  sharedAdmissionScheduler,
  runFactoryInferenceTurn,
  factoryAdmissionSnapshot,
  FactorySqliteStore,
  GitWorkspaceHost,
  FactoryCoordinator,
  GateRunner
} = factoryHostModule.exports;

const execFileAsync = promisify(execFile);
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

const preloadSource = readFileSync(fileURLToPath(new URL("../src/preload/index.ts", import.meta.url)), "utf8");
const mainSource = readFileSync(fileURLToPath(new URL("../src/main/index.ts", import.meta.url)), "utf8");
const factoryServiceSource = readFileSync(
  fileURLToPath(new URL("../src/main/factory-host/factory-host-service.ts", import.meta.url)),
  "utf8"
);

const RESULT_REF = "refs/heads/kripl/factory-result";
const BASE_ROLES = [
  { role: "worker", modelId: "local-model", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 },
  { role: "judge", modelId: "local-model", maxTokensPerTurn: 4000, maxAttempts: 2, timeoutMs: 60000 }
];

const FACTORY_CHANNELS = [
  "kripl:factory-start-execution",
  "kripl:factory-end-execution",
  "kripl:factory-plan",
  "kripl:factory-submit-owner-plan",
  "kripl:factory-propose-owner-plan-revision",
  "kripl:factory-accept-plan-revision",
  "kripl:factory-step",
  "kripl:factory-retry",
  "kripl:factory-run",
  "kripl:factory-control",
  "kripl:factory-accept-task",
  "kripl:factory-upsert-worker",
  "kripl:factory-assign-worker",
  "kripl:factory-register-check",
  "kripl:factory-recovery-status",
  "kripl:factory-recover-run",
  "kripl:factory-handoff",
  "kripl:factory-runs",
  "kripl:factory-checks",
  "kripl:factory-documents",
  "kripl:factory-candidates",
  "kripl:factory-candidate-diff",
  "kripl:factory-activity",
  "kripl:factory-owner-decisions"
];

function countOccurrences(source, needle) {
  let count = 0;
  let index = source.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = source.indexOf(needle, index + needle.length);
  }
  return count;
}

function factoryChannelSet(source) {
  const matches = source.match(/"kripl:factory-[a-z-]+"/g) ?? [];
  return new Set(matches.map((entry) => entry.slice(1, -1)));
}

function handlerBlock(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `missing handler block for ${marker}`);
  const end = source.indexOf("ipcMain.handle(", start + marker.length);
  return source.slice(start, end === -1 ? source.length : end);
}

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
  const root = await mkdtemp(join(tmpdir(), `kripl-surface-${suffix}-`));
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

function createDialogState() {
  return {
    calls: [],
    pick: null,
    invoke: false,
    handoff: false,
    invocationDetail: ""
  };
}

function createDialogs(state) {
  return {
    pickExecutable: async () => {
      state.calls.push("pick");
      return state.pick;
    },
    confirmInvocation: async (_message, detail) => {
      state.calls.push("invoke");
      state.invocationDetail = detail;
      return state.invoke;
    },
    confirmHandoff: async (_message, detail) => {
      state.calls.push("handoff");
      return state.handoff;
    }
  };
}

function createService(fixture, dialogs) {
  return new FactoryHostService({
    databasePath: fixture.databasePath,
    agentDir: join(fixture.root, "agent"),
    endpoint: "http://127.0.0.1:9/v1",
    modelId: "local-model",
    terminationTimeoutMs: 500,
    nativeDialogs: dialogs
  });
}

function createRunDraft(fixture, runId) {
  fixture.store.createRunDraft({
    id: runId,
    name: `Fabric ${runId}`,
    objective: "Prove the factory host surface walkthrough criteria",
    totalTokenBudget: 100000,
    maxSteps: 20,
    workspaceRoot: fixture.privateRoot,
    repositoryPath: fixture.workspace.repositoryPath,
    resultRef: RESULT_REF,
    roles: BASE_ROLES,
    checks: []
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
    this.calls.push({ role: request.role });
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

async function fileExists(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

test(
  "criterion-18: typed factory IPC surface accepts only bounded enumerated commands, exposes no arbitrary command, path import or credentials, and renderer isolation options stay unchanged",
  async () => {
    const preloadChannels = factoryChannelSet(preloadSource);
    const mainChannels = factoryChannelSet(mainSource);
    const expected = new Set(FACTORY_CHANNELS);
    assert.deepEqual([...preloadChannels].sort(), [...expected].sort());
    assert.deepEqual([...mainChannels].sort(), [...expected].sort());
    for (const channel of FACTORY_CHANNELS) {
      assert.ok(mainSource.includes(`"${channel}"`), `main process does not register ${channel}`);
    }
    for (const api of [
      "factoryStartExecution:",
      "factoryEndExecution:",
      "factoryPlan:",
      "factorySubmitOwnerPlan:",
      "factoryProposeOwnerPlanRevision:",
      "factoryAcceptPlanRevision:",
      "factoryStep:",
      "factoryRetry:",
      "factoryRun:",
      "factoryControl:",
      "factoryAcceptTask:",
      "factoryUpsertWorker:",
      "factoryAssignWorker:",
      "factoryRegisterCheck:",
      "factoryRecoveryStatus:",
      "factoryRecoverRun:",
      "factoryHandoff:",
      "factoryListRuns:",
      "factoryListApprovedChecks:",
      "factoryListDocuments:",
      "factoryListCandidates:",
      "factoryCandidateDiff:",
      "factoryExecutionActivity:",
      "factoryOwnerDecisions:"
    ]) {
      assert.ok(preloadSource.includes(api), `preload does not expose ${api}`);
    }

    assert.ok(mainSource.includes(`factoryStartExecution: "kripl:factory-start-execution"`));
    assert.ok(mainSource.includes(`factoryHandoff: "kripl:factory-handoff"`));
    assert.ok(mainSource.includes(`"Invalid planning mode."`));
    assert.ok(mainSource.includes(`"Invalid execution control request."`));
    assert.ok(mainSource.includes(`"Invalid check argv."`));
    assert.ok(mainSource.includes(`"Invalid check timeout."`));
    assert.ok(mainSource.includes(`"Invalid continuous run step bound."`));
    assert.ok(mainSource.includes(`"Handoff checkout must be an opened or known project directory."`));
    assert.ok(mainSource.includes("allowed.add(pathKey(workspace.path))"));
    assert.ok(mainSource.includes("requireDesktopStateStore().snapshot().recentProjects"));
    assert.ok(countOccurrences(mainSource, "factoryRecord(request)") >= 9);
    assert.ok(countOccurrences(mainSource, "factoryText(") >= 10);
    assert.ok(mainSource.includes("factorySequence(record.expectedSequence)"));

    assert.ok(!mainSource.includes("node:child_process"));
    assert.ok(!/execFile\(|execSync\(|spawn\(/.test(mainSource));
    assert.ok(!preloadSource.includes("child_process"));
    assert.ok(!preloadSource.includes("shell.openExternal"));
    assert.ok(!preloadSource.includes("nodeIntegration"));
    assert.ok(!/api[_-]?key|password|secret|credential/i.test(preloadSource));
    assert.equal(countOccurrences(preloadSource, "contextBridge.exposeInMainWorld("), 1);
    assert.ok(preloadSource.includes(`contextBridge.exposeInMainWorld("kripl", api)`));

    assert.equal(countOccurrences(mainSource, "new BrowserWindow("), 2);
    assert.equal(countOccurrences(mainSource, "contextIsolation: true"), 2);
    assert.equal(countOccurrences(mainSource, "nodeIntegration: false"), 2);
    assert.equal(countOccurrences(mainSource, "sandbox: true"), 2);
    assert.ok(!mainSource.includes("nodeIntegration: true"));
    assert.ok(!mainSource.includes("contextIsolation: false"));
    assert.ok(!mainSource.includes("sandbox: false"));

    const fixture = await createFixture("surface-18");
    const state = createDialogState();
    const service = createService(fixture, createDialogs(state));
    try {
      createRunDraft(fixture, "run-surface-18");
      const ref = {
        runId: "run-surface-18",
        executionId: "unused",
        expectedSequence: 0
      };
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "", argv: ["x"], description: "d", timeoutMs: 1000 }),
        /bounded non-empty string/
      );
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "c", argv: [], description: "d", timeoutMs: 1000 }),
        /bounded array/
      );
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "c", argv: [""], description: "d", timeoutMs: 1000 }),
        /bounded array/
      );
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "c", argv: ["x"], description: "", timeoutMs: 1000 }),
        /bounded non-empty string/
      );
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "c", argv: ["x"], description: "d", timeoutMs: 0 }),
        /positive integer/
      );
      await assert.rejects(
        () => service.control({ ...ref, request: "explode" }),
        /unknown execution control request/
      );
      assert.equal(state.calls.length, 0);
    } finally {
      await service.dispose();
      await disposeFixture(fixture);
    }
  }
);

test(
  "criterion-21: owner-approved check registration requires native selection and full-invocation confirmation, fails closed on native-approval or policy denial and never executes model-supplied command text",
  async () => {
    const fixture = await createFixture("checks-21");
    const runId = "run-checks-21";
    const state = createDialogState();
    const service = createService(fixture, createDialogs(state));
    try {
      createRunDraft(fixture, runId);
      const execution = await service.startExecution(runId);
      const ref = {
        runId,
        executionId: execution.executionId,
        expectedSequence: 0
      };
      const toolPath = join(fixture.root, "tools", "check-runner.cmd");

      state.pick = null;
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "check-a", argv: [toolPath, "--strict"], description: "run checks", timeoutMs: 5000 }),
        /native executable selection was cancelled; the check approval failed closed/
      );

      state.pick = toolPath;
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "check-a", argv: [join(fixture.root, "other.exe")], description: "run checks", timeoutMs: 5000 }),
        /does not match the natively selected executable/
      );

      state.invoke = false;
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "check-a", argv: [toolPath, "--strict"], description: "run checks", timeoutMs: 5000 }),
        /full-invocation confirmation was denied; the check approval failed closed/
      );
      assert.deepEqual(await service.listApprovedChecks(runId), []);

      const denyingService = new FactoryHostService({
        databasePath: fixture.databasePath,
        agentDir: join(fixture.root, "agent-denied"),
        endpoint: "http://127.0.0.1:9/v1",
        modelId: "local-model",
        terminationTimeoutMs: 500,
        permissionPolicy: { version: 1, rules: { "shell.dangerous": "deny" } },
        nativeDialogs: createDialogs(state)
      });
      try {
        const denyingExecution = await denyingService.startExecution(runId);
        await assert.rejects(
          () =>
            denyingService.registerApprovedCheck({
              runId,
              executionId: denyingExecution.executionId,
              expectedSequence: fixture.store.sequence(runId),
              checkId: "check-a",
              argv: [toolPath, "--strict"],
              description: "run checks",
              timeoutMs: 5000
            }),
          /effective permission policy denies shell command execution/
        );
      } finally {
        await denyingService.dispose();
      }
      assert.equal(state.calls.filter((call) => call === "pick").length, 3);

      state.invoke = true;
      const registered = await service.registerApprovedCheck({
        ...ref,
        checkId: "check-a",
        argv: [toolPath, "--strict"],
        description: "run checks",
        timeoutMs: 5000
      });
      assert.equal(registered.runId, runId);
      assert.equal(registered.check.kind, "command");
      assert.equal(registered.check.id, "check-a");
      assert.equal(registered.check.timeoutMs, 5000);
      assert.deepEqual(registered.check.argv, [resolve(toolPath), "--strict"]);
      assert.ok(state.invocationDetail.includes("--strict"));
      assert.ok(state.invocationDetail.includes("check-a"));

      const records = await service.listApprovedChecks(runId);
      assert.equal(records.length, 1);
      assert.equal(records[0].check.id, "check-a");
      assert.ok(typeof records[0].approvedAt === "number");

      const journalPath = join(fixture.privateRoot, "approved-checks.jsonl");
      const journal = JSON.parse((await readFile(journalPath, "utf8")).trim());
      assert.ok(Array.isArray(journal.check.argv));
      assert.ok(!("command" in journal.check));
      assert.ok(!("commandLine" in journal.check));
      assert.ok(!("command" in journal));

      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "check-a", argv: [toolPath], description: "duplicate", timeoutMs: 5000 }),
        /already approved for this run/
      );

      const sequence = fixture.store.sequence(runId);
      fixture.store.append(
        runId,
        [
          {
            kind: "run_created",
            config: {
              id: runId,
              name: `Fabric ${runId}`,
              objective: "Prove the factory host surface walkthrough criteria",
              totalTokenBudget: 100000,
              maxSteps: 20
            },
            roles: BASE_ROLES,
            checks: []
          }
        ],
        sequence
      );
      const pickCallsBefore = state.calls.filter((call) => call === "pick").length;
      await assert.rejects(
        () => service.registerApprovedCheck({ ...ref, checkId: "check-b", argv: [toolPath], description: "late", timeoutMs: 5000, expectedSequence: fixture.store.sequence(runId) }),
        /immutable after planning/
      );
      assert.equal(state.calls.filter((call) => call === "pick").length, pickCallsBefore);

      assert.ok(!factoryServiceSource.includes("node:child_process"));
      assert.ok(!/execFile|execSync|spawn\(/.test(factoryServiceSource));
    } finally {
      await service.dispose();
      await disposeFixture(fixture);
    }
  }
);

test(
  "criterion-22: handoff of an integrated candidate requires explicit owner confirmation, is path-scoped and never implicitly modifies the user checkout, merges to main or publishes",
  async () => {
    const fixture = await createFixture("handoff-22");
    const runId = "run-handoff-22";
    const deterministic = new DeterministicAgentTurnHost();
    const state = createDialogState();
    const service = createService(fixture, createDialogs(state));
    try {
      createRunDraft(fixture, runId);
      fixture.store.append(
        runId,
        [
          {
            kind: "run_created",
            config: {
              id: runId,
              name: `Fabric ${runId}`,
              objective: "Prove the factory host surface walkthrough criteria",
              totalTokenBudget: 100000,
              maxSteps: 20
            },
            roles: BASE_ROLES,
            checks: []
          },
          { kind: "tasks_added", tasks: [taskNode("task-a", "output.txt")] }
        ],
        0
      );

      const gate = await GateRunner.create({
        repositoryPath: fixture.workspace.repositoryPath,
        inspectionRoot: join(fixture.root, "inspection")
      });
      const coordinator = new FactoryCoordinator(fixture.store, fixture.workspace, gate, deterministic);
      coordinator.startExecution("exec-handoff-22");
      const continuous = await coordinator.runContinuous("exec-handoff-22", runId);
      assert.equal(continuous.stopReason, "completed");
      const taskState = fixture.store.state(runId).tasks["task-a"];
      assert.equal(taskState.status, "integrated");

      const checkout = join(fixture.root, "checkout");
      await git(fixture.root, ["clone", fixture.source.repositoryPath, "checkout"]);
      assert.equal(await fileExists(join(checkout, "output.txt")), false);
      assert.equal((await git(fixture.source.repositoryPath, ["status", "--porcelain"])).trim(), "");

      const execution = await service.startExecution(runId);
      const handoffRef = () => ({
        runId,
        executionId: execution.executionId,
        expectedSequence: fixture.store.sequence(runId),
        taskId: "task-a",
        checkoutPath: checkout
      });

      state.handoff = false;
      await assert.rejects(() => service.handoffIntegratedTask(handoffRef()), /handoff confirmation was denied; the checkout was not modified/);
      assert.equal(await fileExists(join(checkout, "output.txt")), false);

      await assert.rejects(
        () => service.handoffIntegratedTask({ ...handoffRef(), checkoutPath: join(fixture.root, "missing-directory") }),
        /not a Git working tree/
      );

      await writeFile(join(checkout, "output.txt"), "locally edited\n", "utf8");
      await assert.rejects(() => service.handoffIntegratedTask(handoffRef()), /relevant user files are dirty: output\.txt/);
      assert.equal(await readFile(join(checkout, "output.txt"), "utf8"), "locally edited\n");
      await unlink(join(checkout, "output.txt"));

      state.handoff = true;
      const result = await service.handoffIntegratedTask(handoffRef());
      assert.equal(result.runId, runId);
      assert.equal(result.taskId, "task-a");
      assert.deepEqual(result.copied, ["output.txt"]);
      assert.deepEqual(result.skipped, []);
      assert.equal(await readFile(join(checkout, "output.txt"), "utf8"), "deterministic worker output\n");

      const checkoutHead = (await git(checkout, ["rev-parse", "HEAD"])).trim();
      assert.equal(checkoutHead, fixture.source.revision);
      assert.equal((await git(fixture.source.repositoryPath, ["rev-parse", "main"])).trim(), fixture.source.revision);
      assert.equal((await git(fixture.source.repositoryPath, ["status", "--porcelain"])).trim(), "");
      assert.equal((await git(fixture.workspace.repositoryPath, ["remote"])).trim(), "");
      const resultRef = (await git(fixture.workspace.repositoryPath, ["rev-parse", RESULT_REF])).trim();
      assert.equal(resultRef, result.revision);
      assert.ok((await fixture.workspace.resultRevision()) === result.revision);
    } finally {
      await service.dispose();
      await disposeFixture(fixture);
    }
  }
);

test(
  "criterion-23: ordinary Agent start and send stay serialized through the shared admission and are unchanged alongside Factory inference",
  async () => {
    const stubReply = {
      model: "local-model",
      choices: [{ message: { content: "stub-response" } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 }
    };
    const messages = [{ role: "user", content: "walkthrough admission" }];
    const state = { requestCount: 0, maxInFlight: 0 };
    let inFlight = 0;
    let releaseGate;
    const gate = new Promise((resolveGate) => {
      releaseGate = resolveGate;
    });
    const server = http.createServer((req, res) => {
      state.requestCount += 1;
      inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, inFlight);
      void gate.then(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(stubReply));
        inFlight -= 1;
      });
    });
    await new Promise((listen) => server.listen(0, "127.0.0.1", listen));
    try {
      reconfigureAdmission(`http://127.0.0.1:${server.address().port}/v1`, "local-model");
      assert.equal(sharedAdmissionScheduler().snapshot().servers.length, 1);
      assert.equal(sharedAdmissionScheduler().snapshot().servers[0].capacity, 1);

      const factoryTurn = runFactoryInferenceTurn({ requestId: "surface-factory-1", modelId: "local-model", messages });
      await delay(80);
      assert.equal(state.requestCount, 1);
      assert.equal(factoryAdmissionSnapshot().servers[0].free, 0);

      const agentSend = runAdmitted("local-model", async () => "agent-send-ok");
      await delay(80);
      assert.equal(state.requestCount, 1);
      const held = factoryAdmissionSnapshot();
      assert.equal(held.servers[0].free, 0);
      assert.equal(held.waiting.length, 1);

      releaseGate();
      const [factoryResult, agentResult] = await Promise.all([factoryTurn, agentSend]);
      assert.equal(factoryResult.content, "stub-response");
      assert.equal(agentResult, "agent-send-ok");
      assert.equal(state.requestCount, 1);
      assert.equal(state.maxInFlight, 1);
      const settled = factoryAdmissionSnapshot();
      assert.equal(settled.servers[0].free, 1);
      assert.deepEqual(settled.waiting, []);

      const agentSendBlock = handlerBlock(mainSource, "ipcMain.handle(IPC.agentSend,");
      assert.ok(agentSendBlock.includes("runAdmitted("));
      assert.ok(agentSendBlock.includes("agent.send({ text: message })"));
      const agentStartBlock = handlerBlock(mainSource, "ipcMain.handle(\n    IPC.agentStart,");
      assert.ok(agentStartBlock.includes("isAgentStartRequest(request)"));
      assert.ok(agentStartBlock.includes("reconfigureAdmission("));
      assert.ok(factoryServiceSource.includes("runAdmitted("));
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }
);