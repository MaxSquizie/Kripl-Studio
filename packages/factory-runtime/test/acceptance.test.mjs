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

function integrationIntent(taskId, attemptId, candidateRevision, previousRevision = "rev-0") {
  return {
    kind: "integration_intent_recorded",
    intent: { taskId, attemptId, candidateRevision, previousRevision }
  };
}

const ATTEMPT_STARTED_T2 = { kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 };
const CANDIDATE_SEALED_T2 = {
  kind: "candidate_sealed",
  taskId: "t2",
  attemptId: "t2#1",
  revision: "rev-m",
  files: ["src/multi/main.ts"]
};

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

test("integration intent for a manual-criteria task is rejected without a journaled owner acceptance", () => {
  const prepared = [RUN_CREATED, TASKS_ADDED, ATTEMPT_STARTED, CANDIDATE_SEALED, evidence("unit-tests", "rev-a", "passed")];
  const intentEvent = integrationIntent("t1", "t1#1", "rev-a");

  assert.throws(
    () => buildJournal([...prepared, intentEvent]),
    /missing owner acceptance for manual check "owner-visual"/i
  );

  const withoutCommandEvidence = [...prepared.slice(0, 4), intentEvent];
  assert.throws(() => buildJournal(withoutCommandEvidence), /missing passed evidence for check "unit-tests"/i);

  const wrongRevisionAcceptance = [...prepared, acceptance("rev-b")];
  assert.throws(() => buildJournal(wrongRevisionAcceptance), /owner acceptance revision does not match/i);
});

test("integration intent for a manual-criteria task is allowed with a journaled owner acceptance", () => {
  const accepted = [
    RUN_CREATED,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    acceptance("rev-a")
  ];
  const journal = buildJournal([...accepted, integrationIntent("t1", "t1#1", "rev-a")]);
  assert.deepEqual(journal.state.intents.t1, {
    taskId: "t1",
    attemptId: "t1#1",
    candidateRevision: "rev-a",
    previousRevision: "rev-0"
  });
  assert.equal(journal.state.tasks.t1.status, "integrating");

  const replayed = replayJournal([
    ...accepted,
    integrationIntent("t1", "t1#1", "rev-a")
  ]);
  assert.deepEqual(replayed, journal.state);

  journal.append({ kind: "integration_completed", taskId: "t1", attemptId: "t1#1", revision: "rev-a" });
  assert.equal(journal.state.tasks.t1.status, "integrated");
  assert.equal(journal.state.intents.t1, undefined);
});

test("integration intent rejects failed or unavailable evidence on a manual-criteria task", () => {
  const runWithSmoke = {
    ...RUN_CREATED,
    checks: [
      ...RUN_CREATED.checks,
      { id: "smoke", description: "Smoke check", kind: "command", argv: ["node", "smoke.js"], timeoutMs: 60000 }
    ]
  };
  const intentEvent = integrationIntent("t1", "t1#1", "rev-a");
  const accepted = [
    runWithSmoke,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    acceptance("rev-a")
  ];

  const failedAfterAcceptance = buildJournal([...accepted, evidence("smoke", "rev-a", "failed")]);
  assert.equal(failedAfterAcceptance.state.acceptances["t1#1"].revision, "rev-a");
  assert.throws(
    () => failedAfterAcceptance.append(intentEvent),
    /evidence for check "smoke" on attempt "t1#1" is "failed" and blocks integration/i
  );
  assert.equal(failedAfterAcceptance.state.tasks.t1.status, "in_progress");

  const unavailableBeforeAcceptance = [
    runWithSmoke,
    TASKS_ADDED,
    ATTEMPT_STARTED,
    CANDIDATE_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    evidence("smoke", "rev-a", "unavailable"),
    acceptance("rev-a"),
    intentEvent
  ];
  assert.throws(() => buildJournal(unavailableBeforeAcceptance), /"unavailable" and blocks acceptance/i);
});

test("integration intent for a command-only task is unchanged and needs no owner acceptance", () => {
  const prepared = [
    RUN_CREATED,
    TASKS_ADDED,
    ATTEMPT_STARTED_T2,
    CANDIDATE_SEALED_T2,
    { kind: "evidence_recorded", taskId: "t2", attemptId: "t2#1", checkId: "unit-tests", revision: "rev-m", outcome: "passed" }
  ];
  const intentEvent = integrationIntent("t2", "t2#1", "rev-m");

  assert.throws(() => buildJournal([...prepared, intentEvent]), /missing passed evidence for check "lint"/i);

  const journal = buildJournal([
    ...prepared,
    { kind: "evidence_recorded", taskId: "t2", attemptId: "t2#1", checkId: "lint", revision: "rev-m", outcome: "passed" },
    intentEvent
  ]);
  assert.equal(journal.state.acceptances["t2#1"], undefined);
  assert.deepEqual(journal.state.intents.t2, {
    taskId: "t2",
    attemptId: "t2#1",
    candidateRevision: "rev-m",
    previousRevision: "rev-0"
  });
  assert.equal(journal.state.tasks.t2.status, "integrating");

  journal.append({ kind: "integration_completed", taskId: "t2", attemptId: "t2#1", revision: "rev-m" });
  assert.equal(journal.state.tasks.t2.status, "integrated");
  assert.equal(journal.state.intents.t2, undefined);
});