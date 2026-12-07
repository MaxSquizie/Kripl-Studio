import assert from "node:assert/strict";
import test from "node:test";

import { FactoryJournal, proposeReplan } from "../src/journal.ts";

const RUN_CREATED = {
  kind: "run_created",
  config: {
    id: "fabric-1",
    name: "Replan fabric",
    objective: "Exercise journaled replanning",
    totalTokenBudget: 100000,
    maxSteps: 10
  },
  roles: [
    { role: "worker", modelId: "local-a", maxTokensPerTurn: 8000, maxAttempts: 3, timeoutMs: 120000 }
  ],
  checks: [
    { id: "unit-tests", description: "Run unit tests", kind: "command", argv: ["node", "--test"], timeoutMs: 60000 }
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
      checkIds: ["unit-tests"],
      maxAttempts: 2
    }
  ]
};

function replan(tasks) {
  return { kind: "replan_proposed", tasks };
}

function buildJournal(events) {
  return new FactoryJournal(events);
}

function changedTask(id) {
  return {
    id,
    title: "Follow-up rewritten",
    instruction: "New instruction for a never-started task",
    writeScope: ["src/follow/"],
    dependsOn: [],
    checkIds: ["unit-tests"],
    maxAttempts: 2
  };
}

test("a pending replan proposal blocks attempt_started and only acceptance or discard unblocks it", () => {
  const proposal = replan([changedTask("t2")]);
  const pending = buildJournal([RUN_CREATED, TASKS_ADDED, proposal]);
  assert.deepEqual(pending.state.replanProposal, [changedTask("t2")]);
  assert.throws(
    () => pending.append({ kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 }),
    /blocked while a replan proposal is pending/i
  );
  assert.throws(
    () => pending.append({ kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 }),
    /blocked while a replan proposal is pending/i
  );

  const discarded = buildJournal([RUN_CREATED, TASKS_ADDED, proposal, { kind: "replan_discarded" }]);
  assert.equal(discarded.state.replanProposal, null);
  assert.equal(discarded.state.tasks.t2.node.title, "Follow-up");
  assert.equal(discarded.state.tasks.t2.node.dependsOn.length, 1);
  discarded.append({ kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 });
  assert.equal(discarded.state.tasks.t1.status, "in_progress");

  assert.throws(() => buildJournal([RUN_CREATED, TASKS_ADDED, { kind: "replan_discarded" }]), /no replan proposal is pending/i);
  assert.throws(() => buildJournal([RUN_CREATED, TASKS_ADDED, { kind: "replan_accepted" }]), /no replan proposal is pending/i);
  assert.throws(
    () => buildJournal([RUN_CREATED, TASKS_ADDED, proposal, proposal]),
    /already pending/i
  );
});

test("acceptance applies only never-started additions and changes and unblocks dispatch", () => {
  const proposal = replan([
    changedTask("t2"),
    {
      id: "t3",
      title: "Extra",
      instruction: "A task introduced by the replan",
      writeScope: ["src/extra/"],
      dependsOn: ["t2"],
      checkIds: ["unit-tests"],
      maxAttempts: 2
    }
  ]);
  const journal = buildJournal([RUN_CREATED, TASKS_ADDED, proposal, { kind: "replan_accepted" }]);
  assert.equal(journal.state.replanProposal, null);
  assert.equal(journal.state.tasks.t2.node.title, "Follow-up rewritten");
  assert.deepEqual(journal.state.tasks.t2.node.dependsOn, []);
  assert.equal(journal.state.tasks.t3.status, "queued");
  assert.equal(journal.state.tasks.t3.attemptCount, 0);
  assert.deepEqual(journal.replay(), journal.state);

  journal.append({ kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 });
  assert.equal(journal.state.tasks.t2.status, "in_progress");
  assert.throws(
    () => journal.append({ kind: "attempt_started", taskId: "t3", attemptId: "t3#1", attemptNo: 1 }),
    /not integrated/i
  );
  assert.throws(
    () => buildJournal([RUN_CREATED, TASKS_ADDED, replan([{ ...changedTask("t2"), id: "t9", dependsOn: ["t9"] }])]),
    /self|cycle/i
  );
  assert.throws(
    () => buildJournal([RUN_CREATED, TASKS_ADDED, replan([{ ...changedTask("t2"), checkIds: ["ghost"] }])]),
    /unknown check id/i
  );
  assert.throws(
    () => buildJournal([RUN_CREATED, TASKS_ADDED, replan([changedTask("t2"), changedTask("t2")])]),
    /duplicate replan task id/i
  );
});

test("proposals touching attempted task contracts are rejected", () => {
  const started = [
    RUN_CREATED,
    TASKS_ADDED,
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 }
  ];
  assert.throws(
    () => buildJournal([...started, replan([{ ...changedTask("t2"), id: "t1" }])]),
    /immutable/i
  );

  const failedRetry = [
    ...started,
    { kind: "task_failed", taskId: "t1", attemptId: "t1#1", attemptNo: 1, reason: "worker crashed" },
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#2", attemptNo: 2 }
  ];
  assert.equal(buildJournal(failedRetry).state.tasks.t1.status, "in_progress");
  assert.throws(
    () => buildJournal([...failedRetry, replan([{ ...changedTask("t2"), id: "t1" }])]),
    /immutable/i
  );
});

test("proposeReplan triggers on maxAttempts exhaustion and never while a proposal is pending", () => {
  const running = buildJournal([RUN_CREATED, TASKS_ADDED, { kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 }]);
  assert.equal(proposeReplan(running.state), null);

  const retryQueued = [
    RUN_CREATED,
    TASKS_ADDED,
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#1", attemptNo: 1 },
    { kind: "task_failed", taskId: "t1", attemptId: "t1#1", attemptNo: 1, reason: "transient failure" }
  ];
  const retryState = buildJournal(retryQueued).state;
  assert.equal(retryState.tasks.t1.status, "queued");
  assert.equal(proposeReplan(retryState), null);

  const exhausted = [
    ...retryQueued,
    { kind: "attempt_started", taskId: "t1", attemptId: "t1#2", attemptNo: 2 },
    { kind: "task_failed", taskId: "t1", attemptId: "t1#2", attemptNo: 2, reason: "still broken" }
  ];
  const exhaustedState = buildJournal(exhausted).state;
  assert.equal(exhaustedState.tasks.t1.status, "failed");

  const proposed = proposeReplan(exhaustedState);
  assert.ok(proposed);
  assert.equal(proposed.kind, "replan_proposed");
  assert.deepEqual(proposed.tasks, []);

  const applied = buildJournal([RUN_CREATED, TASKS_ADDED]);
  applied.append(proposed);
  assert.notEqual(applied.state.replanProposal, null);
  assert.equal(proposeReplan(applied.state), null);
  assert.throws(
    () => applied.append({ kind: "attempt_started", taskId: "t2", attemptId: "t2#1", attemptNo: 1 }),
    /blocked while a replan proposal is pending/i
  );
  assert.throws(
    () => applied.append(proposeReplan(exhaustedState)),
    /already pending/i
  );

  applied.append({ kind: "replan_accepted" });
  assert.equal(applied.state.replanProposal, null);
  assert.equal(applied.state.tasks.t1.node.title, "Base");
  assert.equal(proposeReplan(applied.state).kind, "replan_proposed");
});