# 12 Final pipeline adjudication record

Task: task-7s-final-v1

This record is the single adjudication artifact for the three manual criteria
`acc-criterion-1`, `acc-criterion-2` and `acc-criterion-3`. It is produced by
static inspection of the committed tree only. No build, typecheck, test, Git or
Node command was executed while writing it; nothing unexecuted is presented as
executed; no gate output is fabricated or simulated. It is the only new file;
no existing evidence file, test file or src file was modified.

## 1. Mechanism and test citations per behavior

### acc-criterion-1: acceptance_hold gating, revision-bound owner acceptance, no re-dispatch

Committed mechanism locations (all in `packages/factory-runtime/`):

- `src/journal.ts`, `FactoryEvent` union member
  `{ kind: "owner_acceptance_recorded"; taskId; attemptId; revision }` and the
  `applyEvent` dispatch case `"owner_acceptance_recorded"`.
- `src/journal.ts`, `applyOwnerAcceptanceRecorded`: fences the event to the
  current attempt (`assertCurrentAttempt`); throws
  `owner acceptance revision does not match the sealed candidate...` unless
  `event.revision` equals the sealed candidate revision for the attempt; throws
  when any evidence record for the attempt has an outcome other than `"passed"`
  (`... and blocks acceptance`); requires passed evidence bound to the same
  revision for every declared command-kind check; only then projects
  `state.acceptances[event.attemptId]` bound to that task, attempt and revision.
- `src/journal.ts`, `applyIntegrationIntentRecorded`: rejects any non-passed
  evidence on the attempt (`... and blocks integration`) and, for every
  `kind: "manual"` check of the task, requires a journaled acceptance whose
  `taskId` and `revision` equal the sealed candidate revision
  (`missing owner acceptance for manual check ...`).
- `src/journal.ts`, `applyAttemptStarted`: a task is dispatchable only while
  `status === "queued"`, so an in-progress or integrating attempt is never
  re-dispatched (`... and not dispatchable`); `applyCandidateSealed` rejects a
  second sealing of the same attempt (`candidate for attempt ... is already
  sealed`) and `applyEvidenceRecorded` rejects duplicate evidence per check per
  attempt, so a held attempt is never rewritten.
- `src/coordinator.ts`, exported `AcceptancePhase` union including
  `"acceptance_hold"`, exported `deriveAcceptancePhase` (returns
  `"acceptance_hold"` when the task declares a manual criterion and no
  acceptance bound to the candidate revision exists), and exported
  `nextIntegrationStep` which returns a step only when
  `deriveAcceptancePhase(state, taskId) === "integration_ready"`, always for
  the same `currentAttemptId` and sealed candidate revision.

Committed tests proving the behavior (verbatim names):

- `test/acceptance.test.mjs`:
  - "owner acceptance is rejected when the revision is not the sealed candidate"
  - "owner acceptance is rejected on failed or unavailable evidence"
  - "owner acceptance is rejected when a declared command check lacks passed evidence"
  - "owner acceptance is recorded when all command checks passed on the current candidate revision"
  - "integration intent for a manual-criteria task is rejected without a journaled owner acceptance"
  - "integration intent for a manual-criteria task is allowed with a journaled owner acceptance"
  - "integration intent rejects failed or unavailable evidence on a manual-criteria task"
- `test/coordinator.test.mjs`:
  - "a manual-criteria attempt holds at acceptance_hold and reaches integration_ready only with bound owner acceptance"
  - "failed or unavailable evidence never yields integration_ready"
  - "nextIntegrationStep continues the same attempt and never dispatches"
- `test/pipeline-integration.test.mjs`:
  - "a manual-criteria attempt holds at acceptance_hold and integrates only with owner acceptance bound to the sealed revision"
    (also asserts re-dispatch, re-sealing and duplicate-evidence rejection:
    `not dispatchable`, `already sealed`, `duplicate evidence`)
  - "failed or unavailable evidence never approves or integrates while the attempt stays fenced"

### acc-criterion-2: replan proposal blocking, never-started-only mutation, immutable attempted contracts

Committed mechanism locations (all in `packages/factory-runtime/src/journal.ts`):

- `FactoryEvent` union members `replan_proposed`, `replan_accepted`,
  `replan_discarded` with their `applyEvent` dispatch cases; `FabricState.replanProposal`.
- `proposeReplan` (exported): returns a `replan_proposed` event only when some
  task has `status === "failed"` and `attemptCount === node.maxAttempts`, and
  never while a proposal is already pending.
- `applyAttemptStarted`: throws `dispatch is blocked while a replan proposal is
  pending` while `state.replanProposal !== null`, so every dispatch is blocked
  until `replan_accepted` or `replan_discarded`.
- `assertNeverStarted` and `validateReplanTasks`: every proposed task must be
  never-started (`attemptCount > 0 || currentAttemptId !== null || lastAttemptId
  !== null` throws `attempted task contract ... is immutable`), must be `queued`,
  must pass `validateTaskNode` and the merged `validateDependencyGraph`; a
  second pending proposal throws `a replan proposal is already pending`.
- `applyReplanAccepted` re-validates the pending proposal at acceptance time and
  applies only additions and never-started replacements; `applyReplanDiscarded`
  clears the proposal without mutating any task.

Committed tests proving the behavior (verbatim names):

- `test/replan.test.mjs`:
  - "a pending replan proposal blocks attempt_started and only acceptance or discard unblocks it"
  - "acceptance applies only never-started additions and changes and unblocks dispatch"
  - "proposals touching attempted task contracts are rejected"
  - "proposeReplan triggers on maxAttempts exhaustion and never while a proposal is pending"
- `test/pipeline-integration.test.mjs`:
  - "exhausted attempts trigger a journaled replan proposal that blocks dispatch until resolved and only touches never-started tasks"
  - "a pending replan proposal blocks new dispatch while the accepted manual-criteria candidate still completes integration after resolution"

### acc-criterion-3: test coverage spanning the three required scenarios

- `acceptance_hold`: `test/coordinator.test.mjs` "a manual-criteria attempt
  holds at acceptance_hold and reaches integration_ready only with bound owner
  acceptance"; `test/pipeline-integration.test.mjs` "a manual-criteria attempt
  holds at acceptance_hold and integrates only with owner acceptance bound to
  the sealed revision" and "a pending replan proposal blocks new dispatch while
  the accepted manual-criteria candidate still completes integration after
  resolution".
- Non-integration of unavailable/failed evidence:
  `test/acceptance.test.mjs` "owner acceptance is rejected on failed or
  unavailable evidence" and "integration intent rejects failed or unavailable
  evidence on a manual-criteria task"; `test/coordinator.test.mjs` "failed or
  unavailable evidence never yields integration_ready";
  `test/pipeline-integration.test.mjs` "failed or unavailable evidence never
  approves or integrates while the attempt stays fenced".
- Replan blocking: the two `test/replan.test.mjs` blocking/acceptance tests and
  both `test/pipeline-integration.test.mjs` replan tests listed above.

## 2. Owner-side verification and the manual-proof status

No gate check IDs are registered in this host for this run. This is recorded in
`blocker.md` and `01-environment.md` in this directory and holds for this task
as well: the session exposes only read, ls, write and edit tools, and the task
instruction forbids running verification commands. Consequently no gate check
was executed for `acc-criterion-1`, `acc-criterion-2` or `acc-criterion-3`, no
gate output exists, and none is fabricated or simulated here. All three
criteria carry proof kind `manual`; their pass/fail establishment is owner-side
manual proof and remains held pending that adjudication. This record does not
mark any criterion passed.

The precise owner-side verification, run from the repository root (the
directory containing the top-level `package.json` with the registered
workspace scripts, verified by inspection of the committed `package.json`),
establishes suite passage:

```text
npm test
npm run typecheck
npm run build
```

The root `test` script includes
`npm test --workspace @kripl/factory-runtime`, whose script is
`node --test test/*.test.mjs` and therefore executes every test file cited
above. Only the owner's actual execution and its observed results establish
passage; nothing in this record substitutes for them.

## 3. Existing tests unchanged relative to the committed baseline

The verbatim pre-change baseline of the pre-existing factory-runtime test files
is recorded in `test/execution-evidence/test-baseline-v1.md`
(`acceptance.test.mjs`, `factory-runtime.test.mjs`, `gate.test.mjs`), which
explicitly permits an extension of `acceptance.test.mjs` only. Direct
read-inspection comparison performed for this record against that baseline:

- `test/factory-runtime.test.mjs`: current file matches the recorded baseline
  block in full.
- `test/gate.test.mjs`: current file matches the recorded baseline block in
  full.
- `test/acceptance.test.mjs`: all four baseline tests
  ("owner acceptance is rejected when the revision is not the sealed
  candidate", "owner acceptance is rejected on failed or unavailable evidence",
  "owner acceptance is rejected when a declared command check lacks passed
  evidence", "owner acceptance is recorded when all command checks passed on
  the current candidate revision") appear verbatim in the current file, which
  additionally contains helper constants and four later integration-intent
  tests. This is the extension the baseline record explicitly permits,
  introduced by previously committed predecessor tasks, not by this task.
- `test/coordinator.test.mjs`, `test/replan.test.mjs` and
  `test/pipeline-integration.test.mjs` are not part of the baseline record;
  they were introduced by later committed tasks (replan, coordinator and
  pipeline-bridge work) and are not "previously existing" tests.

Limitations, stated plainly: this comparison is a read-only inspection in a
session without shell or Git access; it compares against the recorded baseline
document and the committed working tree, not against a fresh `git diff` run
here. The host and owner can independently confirm the unchanged baseline with
Git against the recorded baseline revision. No existing test file was modified
by this task; this record adds exactly one file,
`test/execution-evidence/12-final-pipeline-adjudication.md`, inside the
allowed path.

## Non-claims

- No acceptance criterion is marked passed or satisfied.
- No command output is presented as executed; no gate check exists or ran.
- The unchanged-baseline claim rests on the recorded verbatim baseline plus the
  inspection comparison above, with the Git-diff limitation stated.