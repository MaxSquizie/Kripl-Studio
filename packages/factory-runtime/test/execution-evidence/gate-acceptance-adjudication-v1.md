# Gate acceptance adjudication v1

Task: task-6c-final-accept-v1

This record statically adjudicates the committed tree for acceptance criteria
`acc-acceptance-journal-1` and `acc-acceptance-journal-2`. It is an
inspection-only adjudication. No build, test suite, Git or Node execution was
performed while writing this record; nothing unexecuted is presented as
executed. No criterion is marked passed or satisfied here. The only file
created for this task is this record.

## 1. Baseline identity verification

Baseline: `packages/factory-runtime/test/execution-evidence/test-baseline-v1.md`
("Test file verbatim baseline v1"), which states: "Each code block below quotes
the complete current content of the corresponding file verbatim."

Method and limitation: this adjudication environment provides only inspection
tools (`read`, `ls`, `write`, `edit`); no hashing or process-execution tool is
available. Identity was therefore adjudicated by full-text read of each current
test file against the verbatim quotes in the baseline, line-for-line. Byte-level
identity beyond the quoted text (for example trailing-newline or line-ending
differences invisible to a text read) is not independently verifiable here and
is flagged as a limitation of this record rather than silently assumed.

### packages/factory-runtime/test/factory-runtime.test.mjs

Adjudicated identical to the baseline quote. The full current file, from
`import assert from "node:assert/strict";` through the closing `});` of the
"capacity allocator leases entry and group capacity and restores it on release"
test, matches the baseline block verbatim with no additions, deletions or
reordering.

### packages/factory-runtime/test/gate.test.mjs

Adjudicated identical to the baseline quote. The full current file, from
`import assert from "node:assert/strict";` through the closing `});` of the
"a nonzero process exit resolves to failed rather than unavailable" test,
matches the baseline block verbatim with no additions, deletions or reordering.

### packages/factory-runtime/test/acceptance.test.mjs

Every baseline line is present verbatim and in the original order: the four
baseline tests

1. "owner acceptance is rejected when the revision is not the sealed candidate"
2. "owner acceptance is rejected on failed or unavailable evidence"
3. "owner acceptance is rejected when a declared command check lacks passed evidence"
4. "owner acceptance is recorded when all command checks passed on the current candidate revision"

are unchanged. The delta is exclusively the integration-gating extension:

- Four new tests appended after the last baseline test:
  1. "integration intent for a manual-criteria task is rejected without a journaled owner acceptance"
  2. "integration intent for a manual-criteria task is allowed with a journaled owner acceptance"
  3. "integration intent rejects failed or unavailable evidence on a manual-criteria task"
  4. "integration intent for a command-only task is unchanged and needs no owner acceptance"
- Their shared fixtures: the `integrationIntent` helper and the
  `ATTEMPT_STARTED_T2` / `CANDIDATE_SEALED_T2` constants.

Flagged nuance: the task text describes the delta as "the appended
integration-gating cases". Strictly, the four new tests are appended at the end
of the file, but their helper block is inserted mid-file, immediately after the
`buildJournal` function and before the first baseline test:

```mjs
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
```

This is reported rather than glossed over: the baseline content itself is fully
unmodified, and every added declaration exists solely to serve the
integration-gating cases, but the additions are not purely append-only at end
of file. Whether this satisfies "differs from the baseline only by the appended
integration-gating cases" is left to the independent judge.

## 2. Journal gating verification (packages/factory-runtime/src/journal.ts)

### 2.1 owner_acceptance_recorded (acc-acceptance-journal-1)

Journaled event kind:

```ts
| { kind: "owner_acceptance_recorded"; taskId: string; attemptId: string; revision: string }
```

Current-attempt binding, inside `applyOwnerAcceptanceRecorded`:

```ts
assertCurrentAttempt(task, event.attemptId);
```

Sealed-candidate revision binding:

```ts
const candidate = state.candidates[event.attemptId];
if (!candidate || candidate.revision !== event.revision) {
  throw new FactoryJournalError(
    `owner acceptance revision does not match the sealed candidate for attempt "${event.attemptId}"`
  );
}
```

Rejection on any failed or unavailable evidence for the attempt:

```ts
for (const record of state.evidence) {
  if (record.attemptId === event.attemptId && record.outcome !== "passed") {
    throw new FactoryJournalError(
      `evidence for check "${record.checkId}" on attempt "${event.attemptId}" is "${record.outcome}" and blocks acceptance`
    );
  }
}
```

Command-kind checks must each have passed evidence bound to the same revision;
non-command checks are skipped, so the manual check contributes no evidence
requirement and the journaled acceptance is its sole satisfaction:

```ts
for (const checkId of task.node.checkIds) {
  const check = state.checks.find((definition) => definition.id === checkId);
  if (!check || check.kind !== "command") {
    continue;
  }
  const passed = state.evidence.some(
    (record) =>
      record.attemptId === event.attemptId &&
      record.checkId === checkId &&
      record.revision === event.revision &&
      record.outcome === "passed"
  );
  if (!passed) {
    throw new FactoryJournalError(
      `missing passed evidence for check "${checkId}" on attempt "${event.attemptId}"`
    );
  }
}
state.acceptances[event.attemptId] = {
  taskId: task.node.id,
  attemptId: event.attemptId,
  revision: event.revision
};
```

These guards are exercised by the baseline tests 1-4 quoted in section 1.

### 2.2 integration_intent_recorded (acc-acceptance-journal-2)

Non-passed evidence still blocks integration:

```ts
for (const record of state.evidence) {
  if (record.attemptId === intent.attemptId && record.outcome !== "passed") {
    throw new FactoryJournalError(
      `evidence for check "${record.checkId}" on attempt "${intent.attemptId}" is "${record.outcome}" and blocks integration`
    );
  }
}
```

Inside `applyIntegrationIntentRecorded`, manual-kind checks require the
journaled owner acceptance bound to the task and the sealed candidate
revision; command-kind checks still require passed evidence:

```ts
for (const checkId of task.node.checkIds) {
  const check = state.checks.find((definition) => definition.id === checkId);
  if (!check) {
    continue;
  }
  if (check.kind === "manual") {
    const recorded = state.acceptances[intent.attemptId];
    if (!recorded || recorded.taskId !== task.node.id || recorded.revision !== candidate.revision) {
      throw new FactoryJournalError(
        `missing owner acceptance for manual check "${checkId}" on task "${task.node.id}"`
      );
    }
    continue;
  }
  const passed = state.evidence.some(
    (record) => record.attemptId === intent.attemptId && record.checkId === checkId && record.outcome === "passed"
  );
  if (!passed) {
    throw new FactoryJournalError(`missing passed evidence for check "${checkId}" on task "${task.node.id}"`);
  }
}
```

The candidate binding is established earlier in the same function:

```ts
const candidate = state.candidates[intent.attemptId];
if (!candidate || candidate.revision !== intent.candidateRevision) {
  throw new FactoryJournalError(`integration intent revision does not match a sealed candidate for "${intent.taskId}"`);
}
```

These constructs are exercised by the four new integration-gating tests quoted
in section 1, and by the unchanged baseline tests, which remain in place.

## 3. Owner-side execution handoff

The manual acceptance criteria (proof kind `manual` for both
`acc-acceptance-journal-1` and `acc-acceptance-journal-2`) require execution
evidence that this inspection-only environment cannot produce. The owner
performs, inside the directory `packages/factory-runtime` of the repository
root:

```text
npm run build
npm test
```

Per the committed `packages/factory-runtime/package.json`, these scripts are
declared as:

```json
"build": "tsc -p tsconfig.json",
"test": "node --test test/*.test.mjs"
```

`npm run build` produces the build evidence (compiled output under `dist/`);
`npm test` produces the full-suite execution evidence covering
`acceptance.test.mjs`, `factory-runtime.test.mjs` and `gate.test.mjs`.
Note that this environment did not run either command and reports no result
from them. This record hands off execution; it does not claim it.

Commit note: this adjudication environment has no Git tool. This file is the
only file created or modified for this task and must be committed by the host
during acceptance/integration, as the single new file under
`packages/factory-runtime/test/execution-evidence/`.

## 4. Non-claims

- No acceptance criterion is marked passed or satisfied by this record.
- No build, test suite, Git or Node process was executed while writing this
  record.
- `src/` and all existing test files are unmodified; no further evidence-chain,
  probe or specification files were added.