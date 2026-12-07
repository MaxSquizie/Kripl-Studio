# Coordinator test suite final adjudication handoff (static)

Task: task-8r6-final-v2 — adjudication of the committed coordinator test
deliverable `packages/factory-runtime/test/factory-coordinator.test.mjs` by
static inspection, retaining the original manual criterion `task-8h1-c1`.

Method: static inspection only. This session exposes read/ls/write/edit tools
and no shell, git or test-execution capability; the repository `.git`
directory is additionally refused to this role ("Path unavailable in factory
role"). No command was executed. This record claims no executed results.
Execution proof remains owner-side manual and the criterion stays held.

## Cited deliverable

`packages/factory-runtime/test/factory-coordinator.test.mjs` — read in full
in this session. It imports `FactoryCoordinator` and its collaborators from
`../src` via explicit `.ts` specifiers, drives a real temporary Git repository
(`createSourceRepository` runs actual `git init/config/add/commit/rev-parse`
in a `mkdtemp` root; `GitWorkspaceHost.create` clones it into a private
repository) and a real `FactorySqliteStore` over a temporary database file,
with a deterministic in-memory agent-turn host (`ScriptedAgentHost`,
`SteppingAgentHost`, `CompletingAgentHost`) instead of any model.

## Named tests mapped to the original criterion clauses

| Clause | Named test in the file | Static evidence in the test body |
|---|---|---|
| `initiatePlanning` | `test("initiatePlanning", ...)` | Asserts the returned `{runId, executionId, mode, sequence}`, the mode/execution/sequence guards, `planning is already initiated` rejection, and that no agent turn is issued at planning time. |
| `submitOwnerPlan` | `test("submitOwnerPlan", ...)` | Asserts one-shot owner plan submission, `tasks_added` projection (`tasks.t1.status === "queued"`, dependency `t2 -> t1`), and strict plan-shape rejection (`DomainValidationError` for unknown fields, wrong role, empty tasks, bad titles, `maxAttempts`, empty write scope, unknown check id `ghost-check`, dependency cycle). |
| `acceptOwnerPlanRevision` | `test("acceptOwnerPlanRevision", ...)` | Appends a `replan_proposed` event, asserts `acceptOwnerPlanRevision` returns `acceptedTaskIds ["t1","tnew"]`, clears the proposal, applies the never-started-task revision and queues the added task, and rejects acceptance with no pending proposal. |
| `runStep` with sealed candidate, gate evidence, judge review and bounded retry with rejection feedback | `test("runStep", ...)` | Attempt `t1#1`: candidate files sealed (`firstCandidate.files`), the sealed revision resolved through real Git (`rev-parse --verify <rev>^{commit}`), gate evidence recorded (`checkId "unit-tests"`, `outcome "passed"` bound to the candidate revision), judge review `reject` with the scripted finding. Attempt `t1#2` (bounded retry, `maxAttempts: 2`): retry worker prompt matched against `/Rejection feedback from earlier attempts/` and asserted to contain `attempt "t1#1"` and the judge finding; second judge `accept`; phase `integration_ready`; both reservations settled. |
| bounded `runContinuous` | `test("runContinuousBoundedStepLimit", ...)` | `runContinuous(..., 2)` on a three-task plan returns `stopReason "bound_reached"`, `stepsExecuted 2`, tasks `t1`/`t2` `integrated`, `t3` still `queued`, result ref advanced; non-positive/non-integer step bounds rejected. |
| pause/resume/stop fenced by host-issued execution ID | `test("pauseResumeStopControl", ...)` | `startExecution("exec-control")` fences control: a foreign id `"exec-control-foreign"` is rejected, `pause` blocks the next `runStep` at the boundary, `resume` re-enables it, `stop` blocks a following step; unknown control requests rejected. |
| stale expected-journal-sequence rejection via `StaleSequenceError` | `initiatePlanning`, `submitOwnerPlan`, `acceptOwnerPlanRevision`, `pauseResumeStopControl` | Each asserts `error instanceof StaleSequenceError` with the exact `currentSequence` (`0`, `submission.sequence`, `acceptance.sequence + 1`, `submission.sequence`) and the `stale journal sequence` message; `initiatePlanning` and `submitOwnerPlan` additionally reject non-integer expected sequences via `expectedSequence must be a non-negative integer`. |
| manual hold via `acceptance_hold` | `test("manualProofHoldsAcceptance", ...)` | Run configured with a `kind: "manual"` check; `runContinuous` stops with `stopReason "acceptance_hold"`, `acceptancePhase` is `acceptance_hold`, `pendingIntegration` null, no promotion yet; `recordOwnerAcceptance` moves the task to `integration_ready` and the resumed continuous run ends `completed` with the task `integrated`. |
| unavailable-check hold driving the coordinator stop reason | `test("unavailableVerificationStopsContinuousRunAndHoldsAcceptance", ...)` | A registered check bound to an absent executable yields `outcome "unavailable"` evidence; `runContinuous` stops with `stopReason "unavailable_verification"`, the judge is never called, the task stays `in_progress` at the current attempt, the next continuous run is `blocked`, and `recordOwnerAcceptance` is rejected with `evidence for check "missing-check" on attempt "t1#1" is "unavailable" and blocks acceptance`. |
| durable-intent integration with target `candidateRevision` | `test("durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas", ...)` | Before integration `listPendingIntents` is empty and the result ref is null; `integrateStep` returns `targetRevision === candidateRevision`, `previousRevision` at the 40-zero sentinel, `observedRevision === candidateRevision`; the observed promotion recorded a pending intent carrying `candidateRevision` with `observedRevision: null` and the attempt-bound passed evidence. |
| CAS promotion with expected previous head | `durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas` | The wrapper records `promotion.revision`/`expectedPreviousRevision` (null for the first promotion, `candidateRevision` for the second direct promotion); promotion with a stale expected previous head fails with `GitWorkspaceError` `promotion of ... failed`, and promotion with evidence bound to another revision fails with `is bound to`, leaving the ref unchanged. |
| observed-ref reconciliation | `test("integrationIntentFencesDispatchAndReconcilesObservedRef", ...)` | A pending intent fences `integrateStep`, `runStep` and `runContinuous` (`blocked`); `observeIntegrationRef` at the previous revision reconciles `held`, at an unexpected revision raises `unexpected observed revision`, at the candidate revision reconciles `integrated` with the task status `integrated` and the intent cleared. |

Conflict flag (recorded, not silently resolved): the task instruction phrases
the unavailable-check clause as driving the `unavailable_verification` stop
reason "with acceptance_hold". The committed test asserts `stopReason
"unavailable_verification"` but `acceptancePhase === "gate_run"` (not
`acceptance_hold`) with acceptance blocked by the store's unavailable-evidence
guard. The `acceptance_hold` clause is separately and literally covered by
`manualProofHoldsAcceptance`. Both clauses are therefore substantively covered
by distinct named tests; the owner should note the phase-wording difference
during manual acceptance.

## Cited identifiers are imported and bound within the file

Verified by full-file read. Every identifier referenced in the file is either
imported or declared in the file, and every declared binding is used:

- Node built-ins: `assert` (`node:assert/strict`), `test` (`node:test`),
  `execFile` (`node:child_process`, wrapped as `execFileAsync` via `promisify`),
  `randomBytes` (`node:crypto`), `mkdir`/`mkdtemp`/`rm`/`writeFile`
  (`node:fs/promises`), `tmpdir` (`node:os`), `join` (`node:path`),
  `promisify` (`node:util`).
- `src` imports with explicit `.ts` specifiers, each confirmed as a real
  export of the corresponding committed module by reading the module:
  - `FactoryCoordinator`, `FactoryCoordinatorError` from
    `../src/factory-coordinator.ts` (`export class FactoryCoordinatorError`,
    `export class FactoryCoordinator`);
  - `DomainValidationError` from `../src/graph.ts`;
  - `FactorySqliteStore`, `FactoryStoreError`, `StaleSequenceError` from
    `../src/store.ts` (`StaleSequenceError extends FactoryStoreError`,
    exposing `readonly currentSequence`);
  - `GitWorkspaceError`, `GitWorkspaceHost` from `../src/git-workspace.ts`;
  - `GateRunner` from `../src/gate.ts`.
- File-local declarations, all referenced: `RESULT_REF`, `BASE_ROLES`,
  `UNIT_TESTS`, `MANUAL_PROOF`, `JUDGE_ACCEPT`, `ZERO_PREVIOUS_REVISION`,
  `taskNode`, `directorPlan`, `directorPlanResponse`, `ScriptedAgentHost`,
  `SteppingAgentHost`, `CompletingAgentHost`, `ObservedPromotionWorkspace`,
  `git`, `createSourceRepository`, `createFixture`, `disposeFixture`,
  `seedRunDraft`, `registerUnitTests`.
- Node globals used: `process`, `Error`, `JSON`, `Number`, `Promise`, `Object`.

No identifier is unbound; no helper is referenced that the file does not
define; no imported binding is unused.

## Only test-suite file changed across the coordinator deliverable

Static confirmation performed by reading the committed tree:

- `factory-coordinator.test.mjs` is the only file under
  `packages/factory-runtime/test/` that imports `../src/factory-coordinator.ts`
  (`FactoryCoordinator`). The other suite files import only other `src`
  modules: `coordinator.test.mjs` (`journal.ts`, `coordinator.ts`),
  `pipeline-integration.test.mjs` (`journal.ts`, `coordinator.ts`),
  `e2e-pipeline.test.mjs` (`allocator.ts`, `coordinator.ts`, `gate.ts`,
  `git-workspace.ts`, `journal.ts`, `store.ts`), `acceptance.test.mjs`
  (`journal.ts`), `factory-runtime.test.mjs` (`allocator.ts`, `journal.ts`),
  `gate.test.mjs` (`gate.ts`), `replan.test.mjs` (`journal.ts`). None of them
  references the coordinator deliverable's module or fixtures.
- `src/factory-coordinator.ts` (read in full) imports only `src` modules and
  Node built-ins; no test file is imported from `src`.
- The deliverable is self-contained in the test file: all fixtures, scripted
  hosts and helpers are declared inside it.

Limitation, stated without substitution: a definitive `git diff`/`git status`
changed-set check cannot be executed from this session (no shell/git tool and
`.git` is refused to the factory role). The above is the static equivalent;
the owner's manual acceptance includes confirming the changed set is limited
to `packages/factory-runtime/test/factory-coordinator.test.mjs` plus this
evidence directory when committing. This task adds exactly this one file and
modifies no existing file.

## Owner-side execution command

Single repository-root execution command for the deliverable (run by the
owner; output remains owner-side manual proof, not simulated here):

```text
node --test packages/factory-runtime/test/factory-coordinator.test.mjs
```

## Non-claims

- No test, build, typecheck or suite result is claimed or implied; no output
  is quoted because none was observed.
- The manual criterion `task-8h1-c1` is retained as manual and stays held;
  this record does not mark it passed.
- This file is the only addition; no existing file is modified by this task.