# Clause map: task-8b-c1 vs packages/factory-runtime/test/factory-coordinator.test.mjs

Method: static full-file reads in this session only. The mapped test file
`packages/factory-runtime/test/factory-coordinator.test.mjs` was read in full,
together with a full read of every other file directly under
`packages/factory-runtime/test` (see the inventory in section C). All quoted
assertion lines are copied verbatim from the committed test file; all cited
constructs are committed exports or committed class members in
`packages/factory-runtime/src`, cited by file and identifier. This record was
produced without executing anything: no test, build or shell command was run
and no runtime behavior is claimed beyond what is quoted from source.

## A. Per-clause mapping of criterion task-8b-c1

The five clauses are quoted from the task record. For each clause the named
tests in `factory-coordinator.test.mjs` are listed with the decisive
assertion lines quoted verbatim.

### Clause 1: a stale expected journal sequence rejected fail-closed

Named tests: `initiatePlanning`, `submitOwnerPlan`, `acceptOwnerPlanRevision`,
and `pauseResumeStopControl` (via `runStep`).

`initiatePlanning`:

```javascript
    assert.throws(
      () => coordinator.initiatePlanning("exec-1", freshId, "plan-first", 3),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === 0 &&
        /stale journal sequence: current sequence is 0/.test(error.message)
    );
```

`submitOwnerPlan`:

```javascript
    assert.throws(
      () => coordinator.submitOwnerPlan("exec-1", shapeId, plan, shapeInitiation.sequence + 1),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === shapeInitiation.sequence &&
        /stale journal sequence/.test(error.message)
    );
```

`acceptOwnerPlanRevision`:

```javascript
    assert.throws(
      () => coordinator.acceptOwnerPlanRevision("exec-1", runId, acceptance.sequence),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === acceptance.sequence + 1 &&
        /stale journal sequence/.test(error.message)
    );
```

`pauseResumeStopControl` (stale sequence observed at a step boundary after
a journaled append moved the run sequence):

```javascript
    await assert.rejects(
      () => coordinator.runStep("exec-control", runId, "t1", initiation.sequence),
      (error) =>
        error instanceof StaleSequenceError &&
        error.currentSequence === submission.sequence &&
        /stale journal sequence/.test(error.message)
    );
```

### Clause 2: pause/stop requests fenced by a mismatched or absent execution ID rejected while a matching one takes effect at a task boundary

Named test: `pauseResumeStopControl` (absent-execution fence); the same
fence is asserted for the planning operations in `initiatePlanning`
(`"exec-2" does not match` case and the no-active-execution case).

Absent execution ID, before any `startExecution`:

```javascript
    assert.throws(
      () => coordinator.requestControl("exec-control", "pause"),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /no execution is active for this coordinator/.test(error.message)
    );
```

Mismatched execution ID:

```javascript
    assert.throws(
      () => coordinator.requestControl("exec-control-foreign", "pause"),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /execution "exec-control-foreign" does not match the active execution "exec-control"/.test(error.message)
    );
```

Matching pause takes effect at the task boundary (the next step cannot start):

```javascript
    const paused = coordinator.requestControl("exec-control", "pause");
    assert.equal(paused.executionId, "exec-control");

    await assert.rejects(
      () => coordinator.runStep("exec-control", runId, "t1", store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /execution "exec-control" is pause; a new step cannot start at this boundary/.test(error.message)
    );
```

Matching resume lifts the boundary hold and a step then runs:

```javascript
    coordinator.requestControl("exec-control", "resume");
```

followed in the same test by:

```javascript
    const step = await coordinator.runStep("exec-control", runId, "t1", store.sequence(runId));
    assert.equal(step.attemptId, "t1#1");
    assert.equal(step.phase, "integration_ready");
    assert.equal(step.taskStatus, "in_progress");
```

Matching stop takes effect at the next task boundary:

```javascript
    coordinator.requestControl("exec-control", "stop");

    await assert.rejects(
      () => coordinator.runStep("exec-control", runId, null, store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /execution "exec-control" is stop; a new step cannot start at this boundary/.test(error.message)
    );
```

### Clause 3: a manual or unavailable check outcome holding the task instead of approving it

Named tests: `manualProofHoldsAcceptance`,
`unavailableVerificationStopsContinuousRunAndHoldsAcceptance`.

Manual check: the run halts at the acceptance hold, the task is not approved
and no integration is pending:

```javascript
    const held = await coordinator.runContinuous("exec-hold", runId);
    assert.equal(held.stopReason, "acceptance_hold");
    assert.equal(held.stepsExecuted, 1);
    assert.equal(held.stoppedTaskId, "t1");
    assert.equal(held.steps[0].attemptId, "t1#1");
    assert.equal(held.steps[0].phase, "acceptance_hold");
    assert.equal(held.steps[0].taskStatus, "in_progress");
```

```javascript
    assert.equal(coordinator.acceptancePhase(runId, "t1"), "acceptance_hold");
    assert.notEqual(coordinator.acceptancePhase(runId, "t1"), "integration_ready");
```

```javascript
    assert.equal(state.reviews["t1#1"].verdict, "accept");
    assert.equal(coordinator.pendingIntegration(runId, "t1"), null);
```

Only the recorded owner acceptance releases the hold:

```javascript
    const acceptance = coordinator.recordOwnerAcceptance("exec-hold", runId, "t1", store.sequence(runId));
    assert.equal(acceptance.attemptId, "t1#1");
    assert.equal(acceptance.revision, state.candidates["t1#1"].revision);
    assert.equal(coordinator.acceptancePhase(runId, "t1"), "integration_ready");
    assert.notEqual(coordinator.pendingIntegration(runId, "t1"), null);
```

Unavailable check: the continuous run stops with `unavailable_verification`,
the evidence carries outcome `unavailable`, and owner acceptance is refused:

```javascript
    const result = await coordinator.runContinuous("exec-unavailable", runId);
    assert.equal(result.runId, runId);
    assert.equal(result.executionId, "exec-unavailable");
    assert.equal(result.stopReason, "unavailable_verification");
    assert.equal(result.stoppedTaskId, "t1");
    assert.equal(result.stepsExecuted, 1);
    assert.equal(result.steps[0].attemptId, "t1#1");
    assert.equal(result.steps[0].phase, "gate_run");
    assert.equal(result.steps[0].taskStatus, "in_progress");
```

```javascript
        {
          taskId: "t1",
          attemptId: "t1#1",
          checkId: "missing-check",
          revision: state.candidates["t1#1"].revision,
          outcome: "unavailable"
        }
```

```javascript
    assert.equal(state.reviews["t1#1"], undefined);
    assert.equal(coordinator.acceptancePhase(runId, "t1"), "gate_run");
    assert.notEqual(coordinator.acceptancePhase(runId, "t1"), "integration_ready");
    assert.equal(coordinator.pendingIntegration(runId, "t1"), null);
    assert.equal(await workspace.resultRevision(), null);
```

```javascript
    assert.throws(
      () => coordinator.recordOwnerAcceptance("exec-unavailable", runId, "t1", store.sequence(runId)),
      (error) =>
        error instanceof FactoryStoreError &&
        /evidence for check "missing-check" on attempt "t1#1" is "unavailable" and blocks acceptance/.test(
          error.message
        )
    );
```

### Clause 4: a rejected candidate retried with preserved feedback within bounded attempts

Named test: `runStep` (the retry path with judge-reject feedback); the
bounded-attempt ceiling is the fixture task contract
(`taskNode` sets `maxAttempts: 2`).

First attempt rejected, task remains queued for retry:

```javascript
    assert.equal(afterFirst.reviews["t1#1"].verdict, "reject");
    assert.deepEqual(afterFirst.reviews["t1#1"].findings, [finding]);
    assert.equal(afterFirst.tasks.t1.status, "queued");
    assert.equal(afterFirst.tasks.t1.currentAttemptId, null);
```

Retry as a second attempt inside the bounded budget:

```javascript
    const second = await coordinator.runStep("exec-step", runId, "t1", store.sequence(runId));
    assert.equal(second.attemptId, "t1#2");
    assert.equal(second.attemptNo, 2);
    assert.equal(second.phase, "integration_ready");
    assert.equal(second.taskStatus, "in_progress");
```

Preserved rejection feedback in the retried worker prompt:

```javascript
    const retryPrompt = agentHost.workerCalls[1].prompt;
    assert.match(retryPrompt, /Rejection feedback from earlier attempts/);
    assert.ok(retryPrompt.includes('attempt "t1#1"'));
    assert.ok(retryPrompt.includes(finding));
```

The bounded-attempt enforcement itself is not directly asserted in this file;
the named test exercises the retry within a two-attempt contract, and the
committed ceiling check is quoted in section B under `applyAttemptStarted`.

### Clause 5: integration advancing only through the durable intent when the observed ref matches

Named tests:
`durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas`,
`integrationIntentFencesDispatchAndReconcilesObservedRef`.

The durable intent is persisted before promotion, with no observed revision
yet, and the promotion observes exactly that pending intent:

```javascript
    assert.deepEqual(promotion.pendingIntents, [
      {
        taskId: "t1",
        attemptId: "t1#1",
        candidateRevision,
        previousRevision: ZERO_PREVIOUS_REVISION,
        observedRevision: null
      }
    ]);
```

Advancement is claimed only when the observed ref equals the candidate
revision:

```javascript
    assert.equal(integrated.targetRevision, candidateRevision);
    assert.equal(integrated.observedRevision, candidateRevision);
    assert.equal(integrated.sequence, store.sequence(runId));
    assert.equal(await workspace.resultRevision(), candidateRevision);
```

A pending intent fences dispatch until reconciled:

```javascript
    await assert.rejects(
      () => coordinator.integrateStep("exec-reconcile", runId, "t1", store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError &&
        /an integration intent is pending for run "fabric-intent-reconcile" until it is reconciled/.test(
          error.message
        )
    );
    await assert.rejects(
      () => coordinator.runStep("exec-reconcile", runId, null, store.sequence(runId)),
      (error) =>
        error instanceof FactoryCoordinatorError && /an integration intent is pending/.test(error.message)
    );
```

Reconciliation against the observed Git ref: `held` on the previous revision,
refusal on an unexpected head, `integrated` only on a match:

```javascript
    store.observeIntegrationRef(runId, "t1", ZERO_PREVIOUS_REVISION);
    assert.equal(store.reconcileIntegration(runId, "t1"), "held");
    assert.equal(store.state(runId).tasks.t1.status, "integrating");
    assert.equal(store.listPendingIntents(runId).length, 1);

    store.observeIntegrationRef(runId, "t1", "e".repeat(40));
    assert.throws(
      () => store.reconcileIntegration(runId, "t1"),
      (error) =>
        error instanceof FactoryStoreError && /unexpected observed revision/.test(error.message)
    );

    store.observeIntegrationRef(runId, "t1", candidateRevision);
    assert.equal(store.reconcileIntegration(runId, "t1"), "integrated");
    assert.deepEqual(store.listPendingIntents(runId), []);
    const reconciled = store.state(runId);
    assert.equal(reconciled.tasks.t1.status, "integrated");
```

CAS promotion rejects the wrong expected previous head and evidence bound to
another revision:

```javascript
    await assert.rejects(
      () => workspace.promote(secondCandidate.revision, source.revision, []),
      (error) => error instanceof GitWorkspaceError && /promotion of .* failed/.test(error.message)
    );
    await assert.rejects(
      () => workspace.promote(secondCandidate.revision, null, staleEvidence),
      (error) => error instanceof GitWorkspaceError && /is bound to/.test(error.message)
    );
    assert.equal(await workspace.resultRevision(), candidateRevision);
```

## B. Committed source constructs producing each quoted assertion

Each quoted assertion is mapped to the committed construct in
`packages/factory-runtime/src` that produces it, cited by file and identifier.

Clause 1:

- `FactoryCoordinator.initiatePlanning`, `FactoryCoordinator.submitOwnerPlan`,
  `FactoryCoordinator.acceptOwnerPlanRevision`, `FactoryCoordinator.runStep`
  (`packages/factory-runtime/src/factory-coordinator.ts`, exported class
  `FactoryCoordinator`): each routes its `expectedSequence` through the
  committed private members `FactoryCoordinator.assertSequence` and
  `FactoryCoordinator.appendJournal` in the same file; `assertSequence` throws
  the exported `StaleSequenceError` from `packages/factory-runtime/src/store.ts`
  when `store.sequence(runId)` differs from `expectedSequence`, and throws
  `FactoryCoordinatorError` (`packages/factory-runtime/src/factory-coordinator.ts`)
  for the non-integer companion case
  (`expectedSequence must be a non-negative integer`).
- `StaleSequenceError` (`packages/factory-runtime/src/store.ts`,
  `export class StaleSequenceError extends FactoryStoreError`): carries
  `readonly currentSequence` and the message template
  `stale journal sequence: current sequence is ${currentSequence}` matched by
  the quoted regexes.
- `FactorySqliteStore.append` / private `FactorySqliteStore.appendWithinTransaction`
  (`packages/factory-runtime/src/store.ts`): the in-transaction stale check
  `if (current !== expectedSequence) { throw new StaleSequenceError(current); }`
  is the second fail-closed gate for the same clauses.
- `FactorySqliteStore.sequence` and private `FactorySqliteStore.runSequence`
  (`packages/factory-runtime/src/store.ts`): produce the `currentSequence`
  value (`COALESCE(MAX(sequence), 0)`) asserted by `error.currentSequence === 0`
  on a fresh run.

Clause 2:

- `FactoryCoordinator.requestControl`
  (`packages/factory-runtime/src/factory-coordinator.ts`): validates the
  request against the committed `ExecutionControlRequest` type
  (`"pause" | "resume" | "stop"`) and delegates identity to `matchExecution`;
  stores the request in `pendingControl`.
- `FactoryCoordinator.startExecution` and private `FactoryCoordinator.matchExecution`
  (same file): produce `no execution is active for this coordinator` and
  `execution "..." does not match the active execution "..."`, quoted verbatim
  in the assertions.
- `FactoryCoordinator.observeBoundary` / `applyPendingControl` / private
  `boundaryDecision` and `controlToState` (same file): convert a matching
  pending control into `paused`/`stopped` at a boundary.
- `FactoryCoordinator.runStep` and `FactoryCoordinator.integrateStep` (same
  file): the boundary checks
  `execution "${executionId}" is ${decision}; a new step cannot start at this boundary`
  (and the integration variant) produce the quoted pause/stop boundary errors;
  after a matching `resume` the same committed method is the construct that
  lets the step proceed to `integration_ready`.

Clause 3:

- `deriveAcceptancePhase` (`packages/factory-runtime/src/coordinator.ts`,
  exported function): the `manualCriteria && !acceptanceBound` branch returns
  `acceptance_hold`, and the non-passed-evidence branch returns `gate_run`,
  producing the quoted `held.steps[0].phase` / `acceptancePhase` expectations.
- `FactoryCoordinator.acceptancePhase` and `FactoryCoordinator.pendingIntegration`
  (`packages/factory-runtime/src/factory-coordinator.ts`): the public wrappers
  the assertions call; `pendingIntegration` delegates to exported
  `nextIntegrationStep` (`packages/factory-runtime/src/coordinator.ts`),
  which returns `null` unless the phase is `integration_ready`.
- `FactoryCoordinator.runStep` (same file): the committed
  `unavailableChecks` branch settles the reservation and returns the step
  without judge review, and `FactoryCoordinator.runContinuous` turns a
  post-step `in_progress` result into `stopReason: "unavailable_verification"`;
  the `acceptance_hold` phase check in `runContinuous` produces
  `stopReason: "acceptance_hold"`.
- `FactoryCoordinator.recordOwnerAcceptance` (same file): produces the owner
  acceptance event bound to the current sealed candidate revision, releasing
  the hold.
- `applyOwnerAcceptanceRecorded` (`packages/factory-runtime/src/journal.ts`,
  committed module-private function applied through exported `applyEvent`):
  the loop
  `evidence for check "${record.checkId}" on attempt "${event.attemptId}" is "${record.outcome}" and blocks acceptance`
  produces the quoted refusal message; `FactorySqliteStore.append` /
  `appendWithinTransaction` (`packages/factory-runtime/src/store.ts`) wrap the
  resulting `FactoryJournalError` as `FactoryStoreError`, the class asserted in
  the quoted test.

Clause 4:

- `FactoryCoordinator.runStep` (`packages/factory-runtime/src/factory-coordinator.ts`):
  the `review.verdict === "reject"` branch journals `task_failed` with
  `judge rejected the candidate: ${review.findings.join("; ")}`, returning the
  task to `queued` for a bounded retry; `review` itself is parsed by exported
  `parseJudgeReview` (`packages/factory-runtime/src/coordinator.ts`).
- `FactoryCoordinator.rejectionFeedback` and `FactoryCoordinator.workerPrompt`
  (same file): produce the prompt lines asserted by the quoted assertions --
  `Rejection feedback from earlier attempts:` and the per-attempt
  `attempt "${attemptId}": ...` entries carrying the judge findings.
- `applyAttemptStarted` (`packages/factory-runtime/src/journal.ts`, committed
  module-private function applied through exported `applyEvent`): the committed
  bounded-attempt ceiling
  `attempt number for "${task.node.id}" exceeds its bounded attempt limit`
  checked against `task.node.maxAttempts`, which the fixture fixes at 2 via
  the file-local `taskNode` helper in the test file.

Clause 5:

- `FactorySqliteStore.recordIntegrationIntent`,
  `FactorySqliteStore.observeIntegrationRef`,
  `FactorySqliteStore.reconcileIntegration`, `FactorySqliteStore.listPendingIntents`
  (`packages/factory-runtime/src/store.ts`, exported methods of the exported
  class `FactorySqliteStore`): persist the intent row, record the observed ref
  and return `"integrated"` only when `observed === candidateRevision`,
  `"held"` when `observed === previousRevision`, and otherwise throw
  `FactoryStoreError` with
  `unexpected observed revision "${observed}" for integration of task ...`.
- `FactoryCoordinator.integrateStep` (`packages/factory-runtime/src/factory-coordinator.ts`):
  records the intent before promotion, re-verifies evidence on the integrated
  revision, promotes, observes the ref and requires
  `reconciliation === "integrated"`; the pending-intent fence messages quoted
  in the test come from its `listPendingIntents` guard and from
  `FactoryCoordinator.runContinuous` (`an integration intent is pending until
  it is reconciled`).
- `GitWorkspaceHost.promote`, `GitWorkspaceHost.prepareIntegration`,
  `GitWorkspaceHost.resultRevision`, `GitWorkspaceHost.beginAttempt`,
  `GitWorkspaceHost.sealAttempt` (`packages/factory-runtime/src/git-workspace.ts`,
  exported class `GitWorkspaceHost`): the CAS `update-ref` promotion and the
  error templates `promotion of "${target}" failed: ...` and
  `evidence for check "${record.checkId}" is bound to "${record.revision}", not
  the promoted revision "${target}"` matched by the quoted regexes
  `/promotion of .* failed/` and `/is bound to/`; `GitWorkspaceError` and its
  parent classes are exported from the same file.

## C. Inventory of files directly under packages/factory-runtime/test

The inventory below lists every file directly under
`packages/factory-runtime/test` (the `execution-evidence/` subdirectory is not
a direct child and is excluded), with the import status of each checked against
a full read of each file in this session.

| File | Kind | Imports `../src/factory-coordinator.ts` |
| --- | --- | --- |
| `acceptance-evidence.md` | evidence record (Markdown) | no |
| `acceptance.test.mjs` | test suite | no |
| `coordinator.test.mjs` | test suite (imports `../src/journal.ts` and `../src/coordinator.ts`) | no |
| `e2e-pipeline.test.mjs` | test suite (imports `../src/allocator.ts`, `../src/coordinator.ts`, `../src/gate.ts`, `../src/git-workspace.ts`, `../src/journal.ts`, `../src/store.ts`) | no |
| `factory-coordinator-acceptance-record.md` | adjudication record (Markdown; discusses `src/factory-coordinator.ts` but contains no code) | no |
| `factory-coordinator-behavior.md` | behavior fact sheet (Markdown; quotes `src/factory-coordinator.ts` but contains no code) | no |
| `factory-coordinator.test.mjs` | test suite | yes |
| `factory-runtime.test.mjs` | test suite (imports `../src/allocator.ts`, `../src/journal.ts`) | no |
| `gate.test.mjs` | test suite (imports `../src/gate.ts`) | no |
| `pipeline-integration.test.mjs` | test suite (imports `../src/journal.ts`, `../src/coordinator.ts`) | no |
| `replan.test.mjs` | test suite (imports `../src/journal.ts`) | no |

Exactly one file directly under `packages/factory-runtime/test` imports
`factory-coordinator.ts`: `factory-coordinator.test.mjs`, via
`import { FactoryCoordinator, FactoryCoordinatorError } from "../src/factory-coordinator.ts";`.

## D. Session statement

This task edits no existing file: the only addition in this candidate revision
is this new file,
`packages/factory-runtime/test/execution-evidence/coordinator-test-clause-map.md`.
No test was executed in this session; no test result, pass count or runtime
behavior is claimed anywhere in this record beyond assertions quoted verbatim
from the committed source and test files listed above.