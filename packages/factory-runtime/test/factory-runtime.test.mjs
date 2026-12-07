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