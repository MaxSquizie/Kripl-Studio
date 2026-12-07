# Final adjudication: criterion task-8b-c1 against the committed coordinator test

Task: task-8x2-final-adj-v1. Adjudication of manual criterion
`task-8b-c1` against the committed artifacts. This record cites the
committed clause-map record
`packages/factory-runtime/test/execution-evidence/coordinator-test-clause-map.md`
(task task-8x1-clause-map-v1) and the committed source of
`packages/factory-runtime/test/factory-coordinator.test.mjs`. Both were
read in full in this session.

Method: static full-file reads only. This worker session exposes
read/ls/write/edit tools and no shell, git or test-execution capability.
No command was executed and no command output exists for this record.
This task modifies no existing file; this file is its single addition,
within the allowed path
`packages/factory-runtime/test/execution-evidence/coordinator-test-final-adjudication.md`.

## Criterion under adjudication

Criterion `task-8b-c1`, quoted verbatim from the task record:

> The new coordinator test file exercises the committed FactoryCoordinator
> against real temporary Git and SQLite with a deterministic turn host and
> demonstrates sequence fencing, execution-ID fencing of pause/stop,
> manual-evidence hold, bounded retry with preserved feedback and
> ref-confirmed integration, without modifying pre-existing test files.

Proof kind: `manual`. The criterion is not weakened, restated or
interpreted here beyond this quotation.

## The five clauses and the clause each is satisfied by

The five demonstration clauses and their satisfying named tests in the
committed
`packages/factory-runtime/test/factory-coordinator.test.mjs` are those
established by the cited clause-map record, section A, and restated here
against my own full read of the committed test source:

1. Stale expected journal sequence rejected fail-closed
   (`StaleSequenceError` with the exact `currentSequence`).
   Satisfied by the named tests `initiatePlanning`, `submitOwnerPlan`,
   `acceptOwnerPlanRevision` and by `pauseResumeStopControl` (stale
   sequence observed at a step boundary after a journaled append moved the
   run sequence).
2. Pause/stop requests fenced by a mismatched or absent execution ID
   rejected, while a matching request takes effect at a task boundary.
   Satisfied by `pauseResumeStopControl` (absent-execution fence, foreign
   execution-ID rejection, matching `pause`/`stop` boundary holds and
   matching `resume` lifting the boundary), with the same fence asserted
   for the planning operations in `initiatePlanning`.
3. A manual or unavailable check outcome holding the task instead of
   approving it. Satisfied by `manualProofHoldsAcceptance`
   (`stopReason "acceptance_hold"`, hold released only by the recorded
   owner acceptance) and
   `unavailableVerificationStopsContinuousRunAndHoldsAcceptance`
   (`stopReason "unavailable_verification"`, evidence outcome
   `unavailable`, acceptance refused).
4. A rejected candidate retried with preserved feedback within bounded
   attempts. Satisfied by `runStep`: attempt `t1#1` judge-rejected, task
   returned to `queued`, retried as `t1#2` inside the two-attempt fixture
   contract, with the judge finding carried into the retried worker prompt
   (`Rejection feedback from earlier attempts`).
5. Integration advancing only through the durable intent when the
   observed ref matches. Satisfied by
   `durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas`
   (intent persisted before promotion, promotion observing exactly the
   pending intent, CAS rejection of the wrong expected previous head and
   of evidence bound to another revision) and
   `integrationIntentFencesDispatchAndReconcilesObservedRef` (pending
   intent fences dispatch; reconciliation `held` on the previous
   revision, refusal on an unexpected head, `integrated` only on a
   match).

The two setup clauses of the criterion are separately satisfied by the
committed test source:

- Real temporary Git and SQLite with a deterministic turn host: the
  fixture `createFixture` creates a real source repository with `git init`
  and a seed commit, clones it via `GitWorkspaceHost.create`, opens a real
  `FactorySqliteStore` on a temporary database path and injects the
  deterministic in-memory hosts `ScriptedAgentHost`, `SteppingAgentHost`
  and `CompletingAgentHost`; every named test imports
  `FactoryCoordinator` and `FactoryCoordinatorError` from
  `../src/factory-coordinator.ts`, the committed coordinator source.
- Without modifying pre-existing test files: recorded below.

## Import survey by full reads in this session

Every file directly under `packages/factory-runtime/test` was read in
full in this session:

| File | Imports `../src/factory-coordinator.ts` |
| --- | --- |
| `acceptance-evidence.md` | no (Markdown record; contains no imports) |
| `acceptance.test.mjs` | no (imports `../src/journal.ts` only) |
| `coordinator.test.mjs` | no (imports `../src/journal.ts`, `../src/coordinator.ts`) |
| `e2e-pipeline.test.mjs` | no (imports `../src/allocator.ts`, `../src/coordinator.ts`, `../src/gate.ts`, `../src/git-workspace.ts`, `../src/journal.ts`, `../src/store.ts`) |
| `factory-coordinator-acceptance-record.md` | no (Markdown record; contains no imports) |
| `factory-coordinator-behavior.md` | no (Markdown record; contains no imports) |
| `factory-coordinator.test.mjs` | yes (the only file under `packages/factory-runtime/test` that does) |
| `factory-runtime.test.mjs` | no (imports `../src/allocator.ts`, `../src/journal.ts`) |
| `gate.test.mjs` | no (imports `../src/gate.ts`) |
| `pipeline-integration.test.mjs` | no (imports `../src/journal.ts`, `../src/coordinator.ts`) |
| `replan.test.mjs` | no (imports `../src/journal.ts`) |

The only other executable file anywhere under
`packages/factory-runtime/test`,
`packages/factory-runtime/test/execution-evidence/collect.mjs`, was also
read in full and imports only `node:child_process`, `node:fs` and
`node:path`/`node:url`; it does not import `factory-coordinator.ts`. The
Markdown files under the `execution-evidence/` subdirectory are evidence
records and cannot contain import statements. This matches the inventory
recorded in section C of the cited clause-map record.

## Changed-set record

This record states, per its task instruction, that this task and its
dependencies (task-8x1-clause-map-v1, task-1, task-2, task-3, task-4,
task-6, task-6w-final-v1, task-8h-final-v2) modified no pre-existing test
file. The basis is the dependency records read in this session and the
declared change scopes of those tasks: for example, the cited clause-map
record states in its section D that its only addition was that new file,
and the prior final adjudication
`packages/factory-runtime/test/execution-evidence/17-coordinator-final-adjudication.md`
states that no source, test or existing evidence file was modified by it.

Changed-set limitation, stated explicitly: no git or shell tool is
available in this worker session, so the actual committed changed set
could not be verified here. The owner confirms at commit time that the
changed set is limited to the new evidence files listed in the allowed
paths of this task and its dependencies, and that no pre-existing file,
test file or criterion definition was modified.

## Owner-side execution handoff and held status

Criterion `task-8b-c1` carries manual proof
(`"proof": {"kind": "manual"}`). No check ID is registered for this
adjudication and no test was executed by the agent, so no execution
evidence exists from this session and none is fabricated.

Exactly one owner-side proof command is handed off, to be run from the
repository root:

```text
node --test packages/factory-runtime/test/factory-coordinator.test.mjs
```

The criterion `task-8b-c1` remains held pending that owner execution.
This record claims no integration, marks no criterion passed, does not
weaken the criterion and grants no permissions.