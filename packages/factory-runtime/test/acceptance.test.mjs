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