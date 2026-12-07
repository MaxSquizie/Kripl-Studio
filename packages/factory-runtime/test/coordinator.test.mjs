import assert from "node:assert/strict";
import test from "node:test";

import { FactoryJournal, replayJournal } from "../src/journal.ts";
import { deriveAcceptancePhase, nextIntegrationStep, parseJudgeReview } from "../src/coordinator.ts";

const RUN_CREATED = {
  kind: "run_created",
  config: {
    id: "fabric-coord",
    name: "Coordinator fabric",
    objective: "Prove coordinator phase derivation",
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
      title: "Manual-criteria task",
      instruction: "Produce a candidate with manual criteria",
      writeScope: ["src/base/"],
      dependsOn: [],
      checkIds: ["unit-tests", "owner-visual"],
      maxAttempts: 2
    },
    {
      id: "t2",
      title: "Command-only task",
      instruction: "Produce a candidate gated by a command check",
      writeScope: ["src/multi/"],
      dependsOn: [],
      checkIds: ["unit-tests"],
      maxAttempts: 2
    }
  ]
};

const T1_STARTED = { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 };
const T1_SEALED = {
  kind: "candidate_sealed",
  taskId: "t1",
  attemptId: "t1#1",
  revision: "rev-a",
  files: ["src/base/main.ts"]
};
const T2_STARTED = { kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 };
const T2_SEALED = {
  kind: "candidate_sealed",
  taskId: "t2",
  attemptId: "t2#1",
  revision: "rev-m",
  files: ["src/multi/main.ts"]
};

function evidence(checkId, revision, outcome, taskId = "t1", attemptId = "t1#1") {
  return { kind: "evidence_recorded", taskId, attemptId, checkId, revision, outcome };
}

function judgeReview(verdict, findings = [], taskId = "t1", attemptId = "t1#1", revision = "rev-a") {
  return { kind: "judge_reviewed", taskId, attemptId, revision, verdict, findings };
}

function acceptance(revision, taskId = "t1", attemptId = "t1#1") {
  return { kind: "owner_acceptance_recorded", taskId, attemptId, revision };
}

function integrationIntent(taskId, attemptId, candidateRevision, previousRevision = "rev-0") {
  return {
    kind: "integration_intent_recorded",
    intent: { taskId, attemptId, candidateRevision, previousRevision }
  };
}

function buildJournal(events) {
  return new FactoryJournal(events);
}

test("deriveAcceptancePhase reports worker_done until a candidate is sealed", () => {
  const queued = buildJournal([RUN_CREATED, TASKS_ADDED]).state;
  assert.equal(deriveAcceptancePhase(queued, "t1"), "worker_done");

  const started = buildJournal([RUN_CREATED, TASKS_ADDED, T1_STARTED]).state;
  assert.equal(deriveAcceptancePhase(started, "t1"), "worker_done");
  assert.equal(nextIntegrationStep(started, "t1"), null);
});

test("a manual-criteria attempt holds at acceptance_hold and reaches integration_ready only with bound owner acceptance", () => {
  const prepared = [RUN_CREATED, TASKS_ADDED, T1_STARTED, T1_SEALED, evidence("unit-tests", "rev-a", "passed")];
  const beforeJudge = buildJournal(prepared).state;
  assert.equal(deriveAcceptancePhase(beforeJudge, "t1"), "gate_run");
  assert.equal(nextIntegrationStep(beforeJudge, "t1"), null);

  const judged = buildJournal([...prepared, judgeReview("accept", ["looks good"])]).state;
  assert.equal(deriveAcceptancePhase(judged, "t1"), "acceptance_hold");
  assert.equal(nextIntegrationStep(judged, "t1"), null);

  const accepted = buildJournal([...prepared, judgeReview("accept"), acceptance("rev-a")]).state;
  assert.equal(deriveAcceptancePhase(accepted, "t1"), "integration_ready");

  const step = nextIntegrationStep(accepted, "t1");
  assert.deepEqual(step, { taskId: "t1", attemptId: "t1#1", candidateRevision: "rev-a" });

  const integrating = buildJournal([...prepared, judgeReview("accept"), acceptance("rev-a"), integrationIntent("t1", "t1#1", "rev-a")]).state;
  assert.equal(integrating.tasks.t1.status, "integrating");
  assert.equal(nextIntegrationStep(integrating, "t1"), null);

  const completed = buildJournal([
    ...prepared,
    judgeReview("accept"),
    acceptance("rev-a"),
    integrationIntent("t1", "t1#1", "rev-a"),
    { kind: "integration_completed", taskId: "t1", attemptId: "t1#1", revision: "rev-a" }
  ]).state;
  assert.equal(deriveAcceptancePhase(completed, "t1"), "worker_done");
  assert.equal(nextIntegrationStep(completed, "t1"), null);
});

test("a command-only attempt reaches integration_ready with an accepted judge verdict and no owner acceptance", () => {
  const prepared = [RUN_CREATED, TASKS_ADDED, T2_STARTED, T2_SEALED, evidence("unit-tests", "rev-m", "passed", "t2", "t2#1")];
  const judged = buildJournal([...prepared, judgeReview("accept", [], "t2", "t2#1", "rev-m")]).state;
  assert.equal(deriveAcceptancePhase(judged, "t2"), "integration_ready");
  assert.deepEqual(nextIntegrationStep(judged, "t2"), {
    taskId: "t2",
    attemptId: "t2#1",
    candidateRevision: "rev-m"
  });
});

test("failed or unavailable evidence never yields integration_ready", () => {
  const failed = buildJournal([
    RUN_CREATED,
    TASKS_ADDED,
    T1_STARTED,
    T1_SEALED,
    evidence("unit-tests", "rev-a", "failed"),
    judgeReview("accept")
  ]).state;
  assert.notEqual(deriveAcceptancePhase(failed, "t1"), "integration_ready");
  assert.equal(nextIntegrationStep(failed, "t1"), null);

  const unavailable = buildJournal([
    RUN_CREATED,
    TASKS_ADDED,
    T1_STARTED,
    T1_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    evidence("owner-visual", "rev-a", "unavailable")
  ]).state;
  assert.notEqual(deriveAcceptancePhase(unavailable, "t1"), "integration_ready");
  assert.equal(nextIntegrationStep(unavailable, "t1"), null);
});

test("a judge rejection blocks integration_ready even after owner acceptance", () => {
  const rejected = buildJournal([
    RUN_CREATED,
    TASKS_ADDED,
    T1_STARTED,
    T1_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    judgeReview("reject", ["broken contract"]),
    acceptance("rev-a")
  ]).state;
  assert.equal(deriveAcceptancePhase(rejected, "t1"), "judge_reviewed");
  assert.equal(nextIntegrationStep(rejected, "t1"), null);
});

test("the judge_reviewed event is validated against journaled facts", () => {
  const prepared = [RUN_CREATED, TASKS_ADDED, T1_STARTED, T1_SEALED];
  assert.throws(
    () => buildJournal([...prepared, judgeReview("accept", [], "t9", "t1#1", "rev-a")]),
    /unknown task "t9"/i
  );
  assert.throws(
    () => buildJournal([...prepared, judgeReview("accept", [], "t1", "t1#2", "rev-a")]),
    /fenced/i
  );
  assert.throws(
    () => buildJournal([...prepared, judgeReview("accept", [], "t1", "t1#1", "rev-b")]),
    /revision does not match/i
  );
  assert.throws(
    () => buildJournal([RUN_CREATED, TASKS_ADDED, T1_STARTED, judgeReview("accept")]),
    /no candidate sealed/i
  );
  assert.throws(
    () => buildJournal([...prepared, judgeReview("approve")]),
    /verdict must be/i
  );
  assert.throws(
    () => buildJournal([...prepared, judgeReview("accept", "none")]),
    /findings must be an array/i
  );
  assert.throws(
    () => buildJournal([...prepared, judgeReview("accept", ["ok"]), judgeReview("reject")]),
    /already been judge reviewed/i
  );

  const journal = buildJournal([...prepared, judgeReview("accept", ["ok"])]);
  assert.deepEqual(journal.state.reviews["t1#1"], {
    taskId: "t1",
    attemptId: "t1#1",
    revision: "rev-a",
    verdict: "accept",
    findings: ["ok"]
  });
  assert.deepEqual(replayJournal([...prepared, judgeReview("accept", ["ok"])]), journal.state);
});

test("parseJudgeReview is fail-closed against self-chosen revision, identity and malformed input", () => {
  assert.deepEqual(parseJudgeReview({ role: "judge", verdict: "accept", findings: ["ok"] }), {
    verdict: "accept",
    findings: ["ok"]
  });
  assert.deepEqual(parseJudgeReview({ role: "judge", verdict: "reject", findings: [] }), {
    verdict: "reject",
    findings: []
  });

  for (const field of ["revision", "attempt", "attemptId", "judge", "judgeId", "worker", "taskId", "id"]) {
    assert.throws(
      () => parseJudgeReview({ role: "judge", verdict: "accept", findings: [], [field]: "self-chosen" }),
      new RegExp(`must not contain the field "${field}"`, "i")
    );
  }
  assert.throws(
    () => parseJudgeReview({ role: "worker", verdict: "accept", findings: [] }),
    /pinned to "judge"/i
  );
  assert.throws(
    () => parseJudgeReview({ verdict: "accept", findings: [] }),
    /pinned to "judge"/i
  );
  assert.throws(() => parseJudgeReview({ role: "judge", verdict: "approve", findings: [] }), /verdict must be/i);
  assert.throws(() => parseJudgeReview({ role: "judge", verdict: "accept" }), /findings must be an array/i);
  assert.throws(
    () => parseJudgeReview({ role: "judge", verdict: "accept", findings: [1] }),
    /only strings/i
  );
  assert.throws(
    () => parseJudgeReview({ role: "judge", verdict: "accept", findings: Array.from({ length: 65 }, (_, i) => `f${i}`) }),
    /must not exceed 64/i
  );
  for (const malformed of [null, undefined, "not json", "{broken", 42, [], ["judge"]]) {
    assert.throws(() => parseJudgeReview(malformed), /must be a JSON object/i);
  }
});

test("nextIntegrationStep continues the same attempt and never dispatches", () => {
  const prepared = [
    RUN_CREATED,
    TASKS_ADDED,
    T1_STARTED,
    T1_SEALED,
    evidence("unit-tests", "rev-a", "passed"),
    judgeReview("accept"),
    acceptance("rev-a")
  ];
  const journal = buildJournal(prepared);
  const before = journal.state;
  const step = nextIntegrationStep(before, "t1");
  assert.deepEqual(Object.keys(step).sort(), ["attemptId", "candidateRevision", "taskId"]);
  assert.equal(step.attemptId, before.tasks.t1.currentAttemptId);
  assert.equal(step.candidateRevision, before.candidates["t1#1"].revision);
  assert.deepEqual(journal.state, before);

  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "t1", attemptId: "t1#2", attemptNo: 2 }),
    /not dispatchable/i
  );
  journal.append(integrationIntent("t1", "t1#1", "rev-a"));
  assert.equal(journal.state.tasks.t1.status, "integrating");
  assert.equal(journal.state.tasks.t1.currentAttemptId, "t1#1");
  assert.equal(nextIntegrationStep(journal.state, "t1"), null);

  assert.throws(() => nextIntegrationStep(journal.state, "missing"), /unknown task/i);
});