import assert from "node:assert/strict";
import test from "node:test";

import { FactoryJournal, proposeReplan, replayJournal } from "../src/journal.ts";
import { deriveAcceptancePhase, nextIntegrationStep } from "../src/coordinator.ts";

const RUN_CREATED = {
  kind: "run_created",
  config: {
    id: "fabric-pipeline",
    name: "Pipeline fabric",
    objective: "Prove acceptance gating, evidence fail-closed behavior and replan blocking together",
    totalTokenBudget: 100000,
    maxSteps: 20
  },
  roles: [
    { role: "worker", modelId: "local-a", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 }
  ],
  checks: [
    { id: "unit-tests", description: "Run unit tests", kind: "command", argv: ["node", "--test"], timeoutMs: 60000 },
    { id: "smoke", description: "Run smoke check", kind: "command", argv: ["node", "smoke.js"], timeoutMs: 60000 },
    { id: "lint", description: "Run linter", kind: "command", argv: ["node", "lint.js"], timeoutMs: 60000 },
    { id: "owner-visual", description: "Owner visual acceptance", kind: "manual" }
  ]
};

const TASKS_ADDED = {
  kind: "tasks_added",
  tasks: [
    {
      id: "t1",
      title: "Manual-criteria target",
      instruction: "Produce a candidate with manual criteria",
      writeScope: ["src/base/"],
      dependsOn: [],
      checkIds: ["unit-tests", "owner-visual"],
      maxAttempts: 2
    },
    {
      id: "tbad",
      title: "Failed evidence target",
      instruction: "Produce a candidate whose command check fails",
      writeScope: ["src/bad/"],
      dependsOn: [],
      checkIds: ["smoke"],
      maxAttempts: 2
    },
    {
      id: "tun",
      title: "Unavailable evidence target",
      instruction: "Produce a candidate whose command check is unavailable",
      writeScope: ["src/un/"],
      dependsOn: [],
      checkIds: ["lint"],
      maxAttempts: 2
    },
    {
      id: "tslow",
      title: "Single-attempt target",
      instruction: "Exhaust the bounded attempt budget",
      writeScope: ["src/slow/"],
      dependsOn: [],
      checkIds: ["unit-tests"],
      maxAttempts: 1
    },
    {
      id: "tdown",
      title: "Queued downstream target",
      instruction: "Wait behind the replan proposal",
      writeScope: ["src/down/"],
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

function integrationCompleted(taskId, attemptId, revision) {
  return { kind: "integration_completed", taskId, attemptId, revision };
}

function replan(tasks) {
  return { kind: "replan_proposed", tasks };
}

function trackedJournal(initial) {
  const events = [...initial];
  const journal = new FactoryJournal(initial);
  return {
    journal,
    events,
    record(event) {
      journal.append(event);
      events.push(event);
    }
  };
}

test("a manual-criteria attempt holds at acceptance_hold and integrates only with owner acceptance bound to the sealed revision", () => {
  const { journal, events, record } = trackedJournal([RUN_CREATED, TASKS_ADDED]);
  record(T1_STARTED);
  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "worker_done");
  assert.equal(nextIntegrationStep(journal.state, "t1"), null);

  record(T1_SEALED);
  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "gate_run");
  assert.equal(nextIntegrationStep(journal.state, "t1"), null);

  record(evidence("unit-tests", "rev-a", "passed"));
  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "gate_run");
  assert.equal(nextIntegrationStep(journal.state, "t1"), null);

  record(judgeReview("accept", ["meets the contract"]));
  const held = journal.state;
  assert.equal(deriveAcceptancePhase(held, "t1"), "acceptance_hold");
  assert.equal(nextIntegrationStep(held, "t1"), null);
  assert.equal(held.acceptances["t1#1"], undefined);

  assert.throws(
    () => journal.append(integrationIntent("t1", "t1#1", "rev-a")),
    /missing owner acceptance for manual check "owner-visual"/i
  );
  assert.throws(() => journal.append(acceptance("rev-wrong")), /owner acceptance revision does not match/i);
  assert.equal(journal.state.acceptances["t1#1"], undefined);

  record(acceptance("rev-a"));
  const ready = journal.state;
  assert.equal(deriveAcceptancePhase(ready, "t1"), "integration_ready");
  const step = nextIntegrationStep(ready, "t1");
  assert.deepEqual(step, { taskId: "t1", attemptId: "t1#1", candidateRevision: "rev-a" });
  assert.equal(step.attemptId, ready.tasks.t1.currentAttemptId);
  assert.equal(step.candidateRevision, ready.candidates["t1#1"].revision);

  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "t1", attemptId: "t1#2", attemptNo: 2 }),
    /not dispatchable/i
  );
  assert.throws(
    () => journal.append({ kind: "candidate_sealed", taskId: "t1", attemptId: "t1#1", revision: "rev-rewrite", files: ["src/base/main.ts"] }),
    /already sealed/i
  );
  assert.throws(() => journal.append(evidence("unit-tests", "rev-a", "passed")), /duplicate evidence/i);

  record(integrationIntent("t1", "t1#1", "rev-a"));
  assert.equal(journal.state.tasks.t1.status, "integrating");
  assert.equal(nextIntegrationStep(journal.state, "t1"), null);

  record(integrationCompleted("t1", "t1#1", "rev-a"));
  assert.equal(journal.state.tasks.t1.status, "integrated");
  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "worker_done");
  assert.equal(nextIntegrationStep(journal.state, "t1"), null);
  assert.deepEqual(replayJournal(events), journal.state);
});

test("failed or unavailable evidence never approves or integrates while the attempt stays fenced", () => {
  const { journal, events, record } = trackedJournal([RUN_CREATED, TASKS_ADDED]);
  record({ kind: "attempt_started", taskId: "tbad", attemptId: "tbad#1", attemptNo: 1 });
  record({ kind: "candidate_sealed", taskId: "tbad", attemptId: "tbad#1", revision: "rev-b", files: ["src/bad/main.ts"] });
  record(evidence("smoke", "rev-b", "failed", "tbad", "tbad#1"));
  record(judgeReview("accept", ["looks good"], "tbad", "tbad#1", "rev-b"));

  assert.equal(deriveAcceptancePhase(journal.state, "tbad"), "gate_run");
  assert.equal(nextIntegrationStep(journal.state, "tbad"), null);
  assert.throws(() => journal.append(acceptance("rev-b", "tbad", "tbad#1")), /"failed" and blocks acceptance/i);
  assert.throws(
    () => journal.append(integrationIntent("tbad", "tbad#1", "rev-b")),
    /evidence for check "smoke" on attempt "tbad#1" is "failed" and blocks integration/i
  );
  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "tbad", attemptId: "tbad#2", attemptNo: 2 }),
    /not dispatchable/i
  );
  assert.throws(() => journal.append(evidence("smoke", "rev-b", "passed", "tbad", "tbad#1")), /duplicate evidence/i);

  record({ kind: "attempt_started", taskId: "tun", attemptId: "tun#1", attemptNo: 1 });
  record({ kind: "candidate_sealed", taskId: "tun", attemptId: "tun#1", revision: "rev-c", files: ["src/un/main.ts"] });
  record(evidence("lint", "rev-c", "unavailable", "tun", "tun#1"));
  record(judgeReview("accept", ["looks good"], "tun", "tun#1", "rev-c"));

  assert.equal(deriveAcceptancePhase(journal.state, "tun"), "gate_run");
  assert.equal(nextIntegrationStep(journal.state, "tun"), null);
  assert.throws(() => journal.append(acceptance("rev-c", "tun", "tun#1")), /"unavailable" and blocks acceptance/i);
  assert.throws(
    () => journal.append(integrationIntent("tun", "tun#1", "rev-c")),
    /evidence for check "lint" on attempt "tun#1" is "unavailable" and blocks integration/i
  );
  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "tun", attemptId: "tun#2", attemptNo: 2 }),
    /not dispatchable/i
  );

  assert.equal(journal.state.acceptances["tbad#1"], undefined);
  assert.equal(journal.state.acceptances["tun#1"], undefined);
  assert.equal(journal.state.intents.tbad, undefined);
  assert.equal(journal.state.intents.tun, undefined);
  assert.deepEqual(replayJournal(events), journal.state);
});

test("exhausted attempts trigger a journaled replan proposal that blocks dispatch until resolved and only touches never-started tasks", () => {
  const { journal, events, record } = trackedJournal([RUN_CREATED, TASKS_ADDED]);
  assert.equal(proposeReplan(journal.state), null);

  record({ kind: "attempt_started", taskId: "tslow", attemptId: "tslow#1", attemptNo: 1 });
  assert.equal(proposeReplan(journal.state), null);
  record({ kind: "task_failed", taskId: "tslow", attemptId: "tslow#1", attemptNo: 1, reason: "worker exceeded its bounded attempts" });
  assert.equal(journal.state.tasks.tslow.status, "failed");

  const proposal = proposeReplan(journal.state);
  assert.ok(proposal);
  assert.equal(proposal.kind, "replan_proposed");
  record(proposal);
  assert.notEqual(journal.state.replanProposal, null);
  assert.equal(proposeReplan(journal.state), null);
  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "tdown", attemptId: "tdown#1", attemptNo: 1 }),
    /blocked while a replan proposal is pending/i
  );
  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 }),
    /blocked while a replan proposal is pending/i
  );
  assert.throws(() => journal.append(replan([])), /already pending/i);
  assert.deepEqual(journal.replay(), journal.state);

  record({ kind: "replan_discarded" });
  assert.equal(journal.state.replanProposal, null);
  assert.throws(() => journal.append({ kind: "replan_accepted" }), /no replan proposal is pending/i);

  record(T1_STARTED);
  assert.equal(journal.state.tasks.t1.status, "in_progress");

  const attemptedTask = { ...TASKS_ADDED.tasks[0], title: "Rewritten target" };
  assert.throws(() => journal.append(replan([attemptedTask])), /immutable/i);

  const queuedTask = { ...TASKS_ADDED.tasks[4], instruction: "New instruction for a never-started task" };
  const addedTask = {
    id: "tnew",
    title: "Added by replan",
    instruction: "A task introduced by the accepted replan",
    writeScope: ["src/new/"],
    dependsOn: ["tdown"],
    checkIds: ["unit-tests"],
    maxAttempts: 2
  };
  record(replan([queuedTask, addedTask]));
  assert.notEqual(journal.state.replanProposal, null);
  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "tnew", attemptId: "tnew#1", attemptNo: 1 }),
    /blocked while a replan proposal is pending/i
  );

  record({ kind: "replan_accepted" });
  assert.equal(journal.state.replanProposal, null);
  assert.equal(journal.state.tasks.tdown.node.instruction, "New instruction for a never-started task");
  assert.equal(journal.state.tasks.tnew.status, "queued");
  assert.equal(journal.state.tasks.tnew.attemptCount, 0);
  assert.equal(journal.state.tasks.t1.node.title, "Manual-criteria target");

  record({ kind: "attempt_started", taskId: "tdown", attemptId: "tdown#1", attemptNo: 1 });
  assert.equal(journal.state.tasks.tdown.status, "in_progress");
  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "tnew", attemptId: "tnew#1", attemptNo: 1 }),
    /not integrated/i
  );
  assert.deepEqual(replayJournal(events), journal.state);
});

test("a pending replan proposal blocks new dispatch while the accepted manual-criteria candidate still completes integration after resolution", () => {
  const { journal, events, record } = trackedJournal([RUN_CREATED, TASKS_ADDED]);
  record(T1_STARTED);
  record(T1_SEALED);
  record(evidence("unit-tests", "rev-a", "passed"));
  record(judgeReview("accept", ["meets the contract"]));
  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "acceptance_hold");

  record(acceptance("rev-a"));
  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "integration_ready");
  assert.deepEqual(nextIntegrationStep(journal.state, "t1"), {
    taskId: "t1",
    attemptId: "t1#1",
    candidateRevision: "rev-a"
  });

  record({ kind: "attempt_started", taskId: "tslow", attemptId: "tslow#1", attemptNo: 1 });
  record({ kind: "task_failed", taskId: "tslow", attemptId: "tslow#1", attemptNo: 1, reason: "worker exceeded its bounded attempts" });
  record({ kind: "attempt_started", taskId: "tun", attemptId: "tun#1", attemptNo: 1 });
  record({ kind: "candidate_sealed", taskId: "tun", attemptId: "tun#1", revision: "rev-c", files: ["src/un/main.ts"] });
  const proposal = proposeReplan(journal.state);
  assert.ok(proposal);
  record(proposal);

  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "tdown", attemptId: "tdown#1", attemptNo: 1 }),
    /blocked while a replan proposal is pending/i
  );

  record(evidence("lint", "rev-c", "unavailable", "tun", "tun#1"));
  assert.equal(deriveAcceptancePhase(journal.state, "tun"), "gate_run");
  assert.equal(nextIntegrationStep(journal.state, "tun"), null);
  assert.throws(() => journal.append(acceptance("rev-c", "tun", "tun#1")), /"unavailable" and blocks acceptance/i);

  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "integration_ready");
  assert.deepEqual(nextIntegrationStep(journal.state, "t1"), {
    taskId: "t1",
    attemptId: "t1#1",
    candidateRevision: "rev-a"
  });

  record({ kind: "replan_accepted" });
  record(integrationIntent("t1", "t1#1", "rev-a"));
  record(integrationCompleted("t1", "t1#1", "rev-a"));
  assert.equal(journal.state.tasks.t1.status, "integrated");
  assert.equal(deriveAcceptancePhase(journal.state, "t1"), "worker_done");

  record({ kind: "attempt_started", taskId: "tdown", attemptId: "tdown#1", attemptNo: 1 });
  assert.equal(journal.state.tasks.tdown.status, "in_progress");
  assert.deepEqual(replayJournal(events), journal.state);
});