# task-8w2-final-v3 — Unavailable-check hold adjudication record

This record adjudicates the committed coordinator test suite against the
retained criterion `task-8r5a-c1`. It is the only file added by this task; no
source file, existing test or existing evidence record was modified. This
session exposes only read/ls/write/edit tools: no test command was executed
and no Git command was run, so this file is written to the worktree but not
committed here; the host performs the commit during acceptance/integration.
Nothing below is fabricated; all statements are static facts from full reads
of the cited files.

## Verified test

`packages/factory-runtime/test/factory-coordinator.test.mjs` contains exactly
one added named test for this behavior:

```text
unavailableVerificationStopsContinuousRunAndHoldsAcceptance
```

The test:

- Creates a real temporary source Git repository, a `GitWorkspaceHost` private
  clone and a real `FactorySqliteStore` (`createFixture` via `mkdtemp`,
  `git init/commit`, schema-3 store), matching the existing fixture pattern.
- Registers an owner-approved command check `missing-check` whose `argv` binds
  to the absolute path `join(fixture.root, "absent-gate-executable.bin")`, an
  executable that does not exist, alongside the passing `unit-tests` check.
- Drives the committed pipeline through `FactoryCoordinator.runStep` inside
  `runContinuous` using the deterministic in-memory `SteppingAgentHost`
  (in-memory scripted agent-turn host with token usage), importing
  `../src/factory-coordinator.ts`, `../src/store.ts`, `../src/git-workspace.ts`
  and `../src/gate.ts` with explicit `.ts` specifiers.
- Asserts the run halts with `stopReason === "unavailable_verification"` and
  `stoppedTaskId === "t1"`; that the journaled evidence for `missing-check` on
  attempt `t1#1` has `outcome: "unavailable"` while `unit-tests` passed; that
  the Judge never ran (`agentHost.judgeCalls.length === 0`) and the sealed
  candidate is retained with the reservation settled; that no integration or
  promotion occurs (`coordinator.pendingIntegration(runId, "t1") === null` and
  `await workspace.resultRevision() === null` after a second `runContinuous`,
  which is held `blocked` on the unsettled `in_progress` task); and that owner
  acceptance is refused by the journal store:
  `recordOwnerAcceptance` throws a `FactoryStoreError` matching
  `evidence for check "missing-check" on attempt "t1#1" is "unavailable" and blocks acceptance`.

No other file in the repository was modified or removed by this task; the
only change is this record file.

## Exact source symbols relied on

- `ContinuousStopReason` in `packages/factory-runtime/src/factory-coordinator.ts`
  includes the member `"unavailable_verification"`. `FactoryCoordinator.runContinuous`
  returns that stop reason when the executed step leaves the task
  `in_progress` because verification is unavailable (unavailable evidence is
  journaled, the reservation settled, and no Judge turn, integration intent
  or promotion occurs).
- Gate outcome mapping in `packages/factory-runtime/src/gate.ts`:
  `GateRunner.run` executes the approved absolute-path invocation in an
  independent inspection worktree and maps a missing executable
  (`failure.code === "ENOENT"`) to `outcome: "unavailable"` via the private
  `unavailable(...)` helper with detail `the executable "<path>" is not
  available`; timeouts, oversized output, dirty inspections and unknown check
  IDs map the same way, while a nonzero exit maps to `failed` and only a zero
  exit on a clean inspection maps to `passed`.
- Acceptance-refusal validation in the journal store:
  `applyOwnerAcceptanceRecorded` in `packages/factory-runtime/src/journal.ts`
  throws `FactoryJournalError` when any non-passed evidence exists on the
  acceptance attempt (`evidence for check "<id>" on attempt "<id>" is "<outcome>"
  and blocks acceptance`) and requires passed evidence for every bound command
  check on the acceptance revision. `FactorySqliteStore.append` /
  `appendWithinTransaction` in `packages/factory-runtime/src/store.ts` wrap
  the journal validation failure as `FactoryStoreError` and roll back the
  transaction, so the refused acceptance is never journaled.

## Interpretation note flagged for the owner

The criterion phrase "halts/holds via the src-defined 'unavailable_verification'
stop reason together with acceptance_hold" is read against the task
instruction as: the run halts with the source-defined
`unavailable_verification` stop reason while the acceptance flow stays held —
owner acceptance is refused by journal validation and further dispatch is held
(`blocked`). The unavailable-verification path does not reach the
`AcceptancePhase` literal `"acceptance_hold"` (that phase is the manual-criteria
hold covered by the separate committed test `manualProofHoldsAcceptance`); the
unavailable path retains the acceptance at phase `gate_run` and refuses
acceptance recording. This interpretation is stated explicitly rather than
chosen silently; the owner adjudicates the manual criterion.

## Manual proof (single owner-side command, repository root)

Registered in the workspace scripts (`packages/factory-runtime/package.json`
declares `"test": "node --test test/*.test.mjs"`; the root `package.json`
`test` script invokes the same workspace script). Run from the repository root:

```text
npm test --workspace @kripl/factory-runtime
```

This executes every committed factory-runtime suite, including
`factory-coordinator.test.mjs` with the named test above.

## Non-claims

- No test, typecheck or build result is claimed; no command output is quoted.
- Criterion `task-8r5a-c1` has `proof.kind: "manual"`; it is satisfied only by
  the owner running the command above and independently judging the result.