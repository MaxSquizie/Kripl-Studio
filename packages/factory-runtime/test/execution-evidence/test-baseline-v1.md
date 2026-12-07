# Test file verbatim baseline v1

This document records the pre-change baseline of the existing factory-runtime test files. It exists to verify later that the existing test files remain unchanged, except for an explicitly permitted extension of `packages/factory-runtime/test/acceptance.test.mjs`. Each code block below quotes the complete current content of the corresponding file verbatim, labeled with its repository-relative path.

## packages/factory-runtime/test/acceptance.test.mjs

```mjs
import assert from "node:assert/strict";
import test from "node:test";

import { FactoryJournal, replayJournal } from "../src/journal.ts";

const RUN_CREATED = {
  kind: "run_created",
  config: {
    id: "fabric-acc",
    name: "Acceptance fabric",
    objective: "Prove owner acceptance fail-closed behavior",
    totalTokenBudget: 100000,
    maxSteps: 10
  },
  roles: [
    { role: "worker", modelId: "local-a", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 }
  ],
  checks: [
    { id: "unit-tests", description: "Run unit tests", kind: "command", argv: ["node", "--test"], timeoutMs: 60000 },
    { id: "lint", description: "Run linter", kind: "command", argv: ["node", "lint.js"], timeoutMs: 60000 },
    { id: "owner-visual", description: "Owner visual acceptance", kind: "manual" }
  ]
};

const TASKS_ADDED = {
  kind: "tasks_added",
  tasks: [
    {
      id: "t1",
      title: "Acceptance target",
      instruction: "Produce a reviewable candidate",
      writeScope: ["src/base/"],
      dependsOn: [],
      checkIds: ["unit-tests", "owner-visual"],
      maxAttempts: 2
    },
    {
      id: "t2",
      title: "Multi-check target",
      instruction: "Produce a candidate gated by two command checks",
      writeScope: ["src/multi/"],
      dependsOn: [],
      checkIds: ["unit-tests", "lint"],
      maxAttempts: 2
    }
  ]
};

const ATTEMPT_STARTED = { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 };
const CANDIDATE_SEALED = {
  kind: "candidate_sealed",
  taskId: "t1",
  attemptId: "t1#1",
  revision: "rev-a",
  files: ["src/base/main.ts"]
};

function acceptance(revision, taskId = "t1", attemptId = "t1#1") {
  return { kind: "owner_acceptance_recorded", taskId, attemptId, revision };
}

function evidence(checkId, revision, outcome, taskId = "t1", attemptId = "t1#1") {
  return { kind: "evidence_recorded", taskId, attemptId, checkId, revision, outcome };
}

function buildJournal(events) {
  return new FactoryJournal(events);
}

test("owner acceptance is rejected when the revision is not the sealed candidate", () => {
  const wrongRevision = [RUN_CREATED, TASKS_ADDED, ATTEMPT_STARTED, CANDIDATE_SEALED, acceptance("rev-b")];
  assert.throws(() => buildJournal(wrongRevision), /owner acceptance revision does not match/i);

  const unknownRevision = [
    RUN_CREATED,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    acceptance("rev-never-sealed")
  ];
  assert.throws(() => buildJournal(unknownRevision), /owner acceptance revision does not match/i);

  const journal = buildJournal([RUN_CREATED, TASKS_ADDED, ATTEMPT_STARTED, CANDIDATE_SEALED]);
  assert.equal(journal.state.acceptances["t1#1"], undefined);
  assert.throws(() => journal.append(acceptance("rev-b")), /owner acceptance revision does not match/i);
  assert.equal(journal.state.acceptances["t1#1"], undefined);
});

test("owner acceptance is rejected on failed or unavailable evidence", () => {
  const failedEvidence = [
    RUN_CREATED,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "failed"),
    acceptance("rev-a")
  ];
  assert.throws(() => buildJournal(failedEvidence), /"failed" and blocks acceptance/i);

  const unavailableEvidence = [
    RUN_CREATED,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "unavailable"),
    acceptance("rev-a")
  ];
  assert.throws(() => buildJournal(unavailableEvidence), /"unavailable" and blocks acceptance/i);

  const mixedOutcomes = [
    RUN_CREATED,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    acceptance("rev-a")
  ];
  const mixedJournal = buildJournal(mixedOutcomes);
  assert.deepEqual(mixedJournal.state.acceptances["t1#1"], {
    taskId: "t1",
    attemptId: "t1#1",
    revision: "rev-a"
  });
  const blockedAfterRecorded = [
    ...mixedOutcomes,
    { kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 },
    {
      kind: "candidate_sealed",
      taskId: "t2",
      attemptId: "t2#1",
      revision: "rev-m",
      files: ["src/multi/main.ts"]
    },
    evidence("unit-tests", "rev-m", "passed", "t2", "t2#1"),
    { kind: "evidence_recorded", taskId: "t2", attemptId: "t2#1", checkId: "lint", revision: "rev-m", outcome: "unavailable" },
    acceptance("rev-m", "t2", "t2#1")
  ];
  assert.throws(() => buildJournal(blockedAfterRecorded), /"unavailable" and blocks acceptance/i);
});

test("owner acceptance is rejected when a declared command check lacks passed evidence", () => {
  const noEvidence = [RUN_CREATED, TASKS_ADDED, ATTEMPT_STARTED, CANDIDATE_SEALED, acceptance("rev-a")];
  assert.throws(() => buildJournal(noEvidence), /missing passed evidence for check "unit-tests"/i);

  const partialEvidence = [
    RUN_CREATED,
    TASKS_ADDED,
    { kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 },
    {
      kind: "candidate_sealed",
      taskId: "t2",
      attemptId: "t2#1",
      revision: "rev-m",
      files: ["src/multi/main.ts"]
    },
    evidence("unit-tests", "rev-m", "passed", "t2", "t2#1"),
    acceptance("rev-m", "t2", "t2#1")
  ];
  assert.throws(() => buildJournal(partialEvidence), /missing passed evidence for check "lint"/i);
});

test("owner acceptance is recorded when all command checks passed on the current candidate revision", () => {
  const accepted = [
    RUN_CREATED,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "passed")
  ];
  const journal = buildJournal(accepted);
  assert.equal(journal.state.acceptances["t1#1"], undefined);

  journal.append(acceptance("rev-a"));
  const state = journal.state;
  assert.deepEqual(state.acceptances["t1#1"], { taskId: "t1", attemptId: "t1#1", revision: "rev-a" });
  assert.deepEqual(replayJournal([...accepted, acceptance("rev-a")]), state);
  assert.equal(state.tasks.t1.node.checkIds.includes("owner-visual"), true);
  assert.deepEqual(
    state.evidence.filter((record) => record.checkId === "owner-visual"),
    []
  );

  const multiCheckAccepted = [
    ...accepted,
    { kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 },
    {
      kind: "candidate_sealed",
      taskId: "t2",
      attemptId: "t2#1",
      revision: "rev-m",
      files: ["src/multi/main.ts"]
    },
    evidence("unit-tests", "rev-m", "passed", "t2", "t2#1"),
    evidence("lint", "rev-m", "passed", "t2", "t2#1"),
    acceptance("rev-m", "t2", "t2#1")
  ];
  const multiJournal = buildJournal(multiCheckAccepted);
  assert.deepEqual(multiJournal.state.acceptances["t2#1"], {
    taskId: "t2",
    attemptId: "t2#1",
    revision: "rev-m"
  });
});
```

## packages/factory-runtime/test/factory-runtime.test.mjs

```mjs
import assert from "node:assert/strict";
import test from "node:test";

import { CapacityAllocator } from "../src/allocator.ts";
import { FactoryJournal, replayJournal } from "../src/journal.ts";

const RUN_CREATED = {
  kind: "run_created",
  config: {
    id: "fabric-1",
    name: "Demo fabric",
    objective: "Ship the foundation",
    totalTokenBudget: 100000,
    maxSteps: 10
  },
  roles: [
    { role: "worker", modelId: "local-a", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 }
  ],
  checks: [
    { id: "unit-tests", description: "Run unit tests", kind: "command", argv: ["node", "--test"], timeoutMs: 60000 },
    { id: "owner-visual", description: "Owner visual acceptance", kind: "manual" }
  ]
};

const TASKS_ADDED = {
  kind: "tasks_added",
  tasks: [
    {
      id: "t1",
      title: "Base",
      instruction: "Build the base module",
      writeScope: ["src/base/"],
      dependsOn: [],
      checkIds: ["unit-tests"],
      maxAttempts: 2
    },
    {
      id: "t2",
      title: "Follow-up",
      instruction: "Extend the base module",
      writeScope: ["src/follow/"],
      dependsOn: ["t1"],
      checkIds: ["unit-tests", "owner-visual"],
      maxAttempts: 2
    }
  ]
};

const INTEGRATED_T1 = [
  RUN_CREATED,
  TASKS_ADDED,
  { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 },
  { kind: "candidate_sealed", taskId: "t1", attemptId: "t1#1", revision: "rev-a", files: ["src/base/main.ts"] },
  {
    kind: "evidence_recorded",
    taskId: "t1",
    attemptId: "t1#1",
    checkId: "unit-tests",
    revision: "rev-a",
    outcome: "passed"
  },
  {
    kind: "integration_intent_recorded",
    intent: { taskId: "t1", attemptId: "t1#1", candidateRevision: "rev-a", previousRevision: "rev-0" }
  },
  { kind: "integration_completed", taskId: "t1", attemptId: "t1#1", revision: "rev-a" }
];

function buildJournal(events) {
  return new FactoryJournal(events);
}

test("journal replay reproduces the projected state without external I/O", () => {
  const journal = buildJournal(INTEGRATED_T1);
  assert.equal(journal.sequence, INTEGRATED_T1.length);
  assert.deepEqual(journal.replay(), journal.state);
  const replayed = replayJournal(INTEGRATED_T1);
  assert.deepEqual(replayed, journal.state);
  assert.equal(replayed.tasks.t1.status, "integrated");
  assert.equal(replayed.tasks.t2.status, "queued");
});

test("journal rejects dependency cycles in task additions", () => {
  const cyclic = [
    RUN_CREATED,
    {
      kind: "tasks_added",
      tasks: [
        {
          id: "c1",
          title: "One",
          instruction: "First",
          writeScope: ["a/"],
          dependsOn: ["c2"],
          checkIds: [],
          maxAttempts: 1
        },
        {
          id: "c2",
          title: "Two",
          instruction: "Second",
          writeScope: ["b/"],
          dependsOn: ["c1"],
          checkIds: [],
          maxAttempts: 1
        }
      ]
    }
  ];
  assert.throws(() => buildJournal(cyclic), /cycle/i);
});

test("journal rejects unknown check ids", () => {
  const events = [
    RUN_CREATED,
    {
      kind: "tasks_added",
      tasks: [
        {
          id: "t1",
          title: "Bad",
          instruction: "References a check that does not exist",
          writeScope: ["src/"],
          dependsOn: [],
          checkIds: ["ghost-check"],
          maxAttempts: 1
        }
      ]
    }
  ];
  assert.throws(() => buildJournal(events), /unknown check id/i);
});

test("journal freezes attempted task contracts and allows revising never-started tasks", () => {
  const revised = [
    RUN_CREATED,
    TASKS_ADDED,
    {
      kind: "tasks_revised",
      tasks: [
        {
          id: "t2",
          title: "Follow-up renamed",
          instruction: "Extended instruction",
          writeScope: ["src/follow/"],
          dependsOn: ["t1"],
          checkIds: ["unit-tests"],
          maxAttempts: 2
        }
      ]
    },
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 },
    {
      kind: "tasks_revised",
      tasks: [
        {
          id: "t1",
          title: "Mutated",
          instruction: "Cannot change an attempted task",
          writeScope: ["src/base/"],
          dependsOn: [],
          checkIds: ["unit-tests"],
          maxAttempts: 2
        }
      ]
    }
  ];
  const before = buildJournal(revised.slice(0, 4));
  assert.equal(before.state.tasks.t2.node.title, "Follow-up renamed");
  assert.throws(() => buildJournal(revised), /immutable/i);
});

test("journal fences stale attempts and dispatches only after dependencies integrate", () => {
  const events = [
    RUN_CREATED,
    TASKS_ADDED,
    { kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 }
  ];
  assert.throws(() => buildJournal(events), /not integrated/i);

  const retrySequence = [
    ...INTEGRATED_T1.slice(0, 2),
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 },
    { kind: "task_failed", taskId: "t1", attemptId: "t1#1", attemptNo: 1, reason: "worker crashed" },
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#2", attemptNo: 2 },
    {
      kind: "candidate_sealed",
      taskId: "t1",
      attemptId: "t1#1",
      revision: "rev-stale",
      files: ["src/base/main.ts"]
    }
  ];
  assert.throws(() => buildJournal(retrySequence), /fenced/i);

  const overBudget = [
    RUN_CREATED,
    TASKS_ADDED,
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 },
    { kind: "token_usage_recorded", taskId: "t1", attemptId: "t1#1", tokens: 100001 }
  ];
  assert.throws(() => buildJournal(overBudget), /budget/i);
});

test("capacity allocator leases entry and group capacity and restores it on release", () => {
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
        capabilities: ["text", "vision"],
        resourceGroups: ["gpu-0"],
        capacity: 4
      }
    ],
    resourceGroups: [{ id: "gpu-0", capacity: 2 }]
  });

  const first = allocator.acquire({ modelId: "local-a", role: "worker", capabilities: ["text"], resourceGroups: ["gpu-0"] });
  assert.equal(first.modelId, "local-a");

  const second = allocator.acquire({ modelId: "local-a", role: "worker", capabilities: ["text"], resourceGroups: ["gpu-0"] });
  assert.equal(second.modelId, "local-b");
  assert.equal(allocator.snapshot().groups[0].free, 0);

  assert.throws(
    () => allocator.acquire({ modelId: "local-b", role: "worker", capabilities: ["text"], resourceGroups: ["gpu-0"] }),
    /no available capacity/i
  );

  allocator.release(first.leaseId);
  const third = allocator.acquire({ modelId: "local-a", role: "worker", capabilities: ["text"], resourceGroups: ["gpu-0"] });
  assert.equal(third.modelId, "local-a");

  assert.throws(
    () => allocator.acquire({ modelId: "local-b", role: "worker", capabilities: ["text"], resourceGroups: ["gpu-9"] }),
    /unknown resource group/i
  );
  assert.throws(() => allocator.release("lease-999"), /unknown lease/i);
  assert.throws(
    () => new CapacityAllocator({
      entries: [
        {
          model: { provider: "local-openai", id: "local-a", name: "Local A", local: true },
          role: "worker",
          capabilities: ["text"],
          resourceGroups: [],
          capacity: 0
        }
      ],
      resourceGroups: []
    }),
    /positive integer capacity/i
  );
});
```

## packages/factory-runtime/test/gate.test.mjs

```mjs
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { GateError, GateRunner } from "../src/gate.ts";

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout;
}

async function pathExists(path) {
  return access(path).then(
    () => true,
    () => false
  );
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), `kripl-gate-${randomBytes(6).toString("hex")}-`));
  const repositoryPath = join(root, "repo");
  const inspectionRoot = join(root, "inspection");
  await mkdir(repositoryPath, { recursive: true });
  await git(repositoryPath, ["init", "--initial-branch=main"]);
  await git(repositoryPath, ["config", "user.name", "Gate Test"]);
  await git(repositoryPath, ["config", "user.email", "gate-test@kripl.local"]);
  await git(repositoryPath, ["config", "core.autocrlf", "false"]);
  await writeFile(join(repositoryPath, "seed.txt"), "seed\n");
  await git(repositoryPath, ["add", "seed.txt"]);
  await git(repositoryPath, ["commit", "-m", "seed"]);
  const revision = (await git(repositoryPath, ["rev-parse", "HEAD"])).trim();
  return { root, repositoryPath, inspectionRoot, revision };
}

async function withGate(options, fn) {
  const fixture = await createFixture();
  try {
    const gate = await GateRunner.create({
      repositoryPath: fixture.repositoryPath,
      inspectionRoot: fixture.inspectionRoot,
      ...options
    });
    await fn(gate, fixture);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

function nodeArgv(script) {
  return [process.execPath, "-e", script];
}

function request(revision, checkId) {
  return { taskId: "t1", attemptId: "t1#1", checkId, revision };
}

test("approved commands require absolute executable paths and pass on a clean checkout", async () => {
  await withGate({}, async (gate, fixture) => {
    assert.throws(
      () => gate.registerCommand({ id: "relative", description: "Relative", argv: ["node", "-e", ""] }),
      (error) => error instanceof GateError && /absolute executable path/i.test(error.message)
    );

    gate.registerCommand({ id: "ok", description: "Exit zero", argv: nodeArgv("") });
    assert.deepEqual(gate.registeredCheckIds(), ["ok"]);
    assert.throws(
      () => gate.registerCommand({ id: "ok", description: "Duplicate", argv: nodeArgv("") }),
      /immutable/i
    );

    const result = await gate.run(request(fixture.revision, "ok"));
    assert.equal(result.outcome, "passed");
    assert.equal(result.checkId, "ok");
    assert.equal(result.revision, fixture.revision);
  });
});

test("unknown check ids and model-supplied command strings never execute and resolve to unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    const marker = join(fixture.root, "marker.txt");
    gate.registerCommand({
      id: "touch-marker",
      description: "Writes a marker file",
      argv: nodeArgv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`)
    });

    const unknown = await gate.run(request(fixture.revision, "ghost-check"));
    assert.equal(unknown.outcome, "unavailable");
    assert.match(unknown.detail, /unknown check id/i);

    const commandString = await gate.run(request(fixture.revision, 'node -e require("child_process").execSync("calc")'));
    assert.equal(commandString.outcome, "unavailable");
    assert.match(commandString.detail, /unknown check id/i);

    assert.equal(await pathExists(marker), false);

    const controlled = await gate.run(request(fixture.revision, "touch-marker"));
    assert.equal(controlled.outcome, "passed");
    assert.equal(await pathExists(marker), true);
  });
});

test("a timed-out check resolves to unavailable with a bounded wait", async () => {
  await withGate({ defaultTimeoutMs: 400 }, async (gate, fixture) => {
    gate.registerCommand({
      id: "slow",
      description: "Sleeps far longer than the timeout",
      argv: nodeArgv("setTimeout(() => undefined, 20000)")
    });
    const result = await gate.run(request(fixture.revision, "slow"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /timed out/i);
  });
});

test("a missing executable resolves to unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    const missing = join(fixture.root, "no-such-executable.exe");
    gate.registerCommand({ id: "missing", description: "Missing executable", argv: [missing] });
    const result = await gate.run(request(fixture.revision, "missing"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /not available/i);
  });
});

test("oversized check output resolves to unavailable", async () => {
  await withGate({ maxOutputBytes: 128 }, async (gate, fixture) => {
    gate.registerCommand({
      id: "noisy",
      description: "Prints far more than the bounded buffer",
      argv: nodeArgv('process.stdout.write("x".repeat(8192))')
    });
    const result = await gate.run(request(fixture.revision, "noisy"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /bounded buffer/i);
  });
});

test("a check that mutates the inspection checkout resolves to unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    gate.registerCommand({
      id: "mutator",
      description: "Writes a file into the checkout",
      argv: nodeArgv('require("node:fs").writeFileSync("dirty.txt", "x")')
    });
    const result = await gate.run(request(fixture.revision, "mutator"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /mutated/i);
  });
});

test("a nonzero process exit resolves to failed rather than unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    gate.registerCommand({ id: "exit3", description: "Exits with code 3", argv: nodeArgv("process.exit(3)") });
    const result = await gate.run(request(fixture.revision, "exit3"));
    assert.equal(result.outcome, "failed");
    assert.match(result.detail, /code 3/);
  });
});
```