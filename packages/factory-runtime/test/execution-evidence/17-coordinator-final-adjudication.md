# Coordinator acceptance handoff record (final, static)

Task: task-8h-final-v2 — mapping of every clause of manual criterion
`task-8a-c1` to concrete committed symbols and named tests, citing the
prior execution-attempt evidence record verbatim, and stating plainly that
the criterion remains held pending owner-side manual execution.

Method: static inspection only. This session exposes read/ls/write/edit
tools and no shell, git or test-execution capability. No command was
executed. No output is quoted because none was observed. No source file,
test file or existing evidence file is modified by this task; this file is
the single addition. No criterion passage is asserted.

The mapping below reuses the verified findings of the prior adjudication
record `coordinator-test-adjudication-v2.md` (task task-8r6-final-v2) for
the test-file facts (fixture construction, imports, named-test bodies and
the recorded conflict flag) and adds only the direct verification of the
committed `src` symbols and the `src/index.ts` re-export line, performed by
full read of `packages/factory-runtime/src/factory-coordinator.ts` and
`packages/factory-runtime/src/index.ts` in this session.

## Cited source symbols

`packages/factory-runtime/src/factory-coordinator.ts`, committed, read in
full in this session:

- `export class FactoryCoordinator` — constructor
  `constructor(store: FactorySqliteStore, workspace: GitWorkspaceHost, gate: GateRunner, agentHost: AgentTurnHost)`
  composing the committed `FactorySqliteStore` (`./store.ts`),
  `GitWorkspaceHost` and `SealedCandidate`/`AttemptWorkspace`
  (`./git-workspace.ts`), `GateRunner` (`./gate.ts`), the injected generic
  `AgentTurnHost`, and the pure coordinator helpers
  `deriveAcceptancePhase`, `nextIntegrationStep`, `parseJudgeReview`
  (imported from `./coordinator.ts`) plus `validateTaskNode`,
  `validateDependencyGraph` and the strict `parsePlanSubmission`
  (from `./graph.ts` and locally).
- `export class FactoryCoordinatorError extends Error`.
- Operations: `initiatePlanning`, `submitOwnerPlan`,
  `acceptOwnerPlanRevision`, `runStep`, `integrateStep`, `runContinuous`,
  `startExecution`/`endExecution`, `requestControl`, `observeBoundary`/
  `applyPendingControl`, `recordOwnerAcceptance`, `acceptancePhase`,
  `pendingIntegration`, `judgeReview`.
- Fencing: `assertSequence` (throws
  `expectedSequence must be a non-negative integer` and
  `StaleSequenceError` from `./store.ts` on mismatch) and `matchExecution`
  (rejects foreign execution IDs and calls without an active execution);
  every journaled write goes through `appendJournal` -> `assertSequence`
  -> `store.append`.
- Durable-intent integration inside `integrateStep`:
  `workspace.prepareIntegration`, `store.recordIntegrationIntent`,
  `workspace.promote` with the expected previous head and evidence,
  `workspace.resultRevision` observation, `store.observeIntegrationRef`
  and `store.reconcileIntegration`, refusing anything but
  `"integrated"` and leaving dispatch blocked on failure.
- `export type ContinuousStopReason = "completed" | "paused" | "stopped" |
  "bound_reached" | "task_failed" | "unavailable_verification" |
  "acceptance_hold" | "blocked"`; `runContinuous` returns it, stopping on
  `acceptance_hold` and `unavailable_verification` instead of proceeding.

`packages/factory-runtime/src/index.ts`, verbatim re-export line (one of
two lines, quoted exactly as committed):

```typescript
export * from "./factory-coordinator.js";
```

This is the export path that makes `FactoryCoordinator` (and
`FactoryCoordinatorError`, `AgentTurnHost`, `ContinuousStopReason`, the
request/result interfaces) part of the `@kripl/factory-runtime` package
surface.

## Cited named tests

`packages/factory-runtime/test/factory-coordinator.test.mjs` — the suite
added by task task-8h1-coord-suite-v1. Its facts (real temporary Git
repositories via `createSourceRepository`, real `FactorySqliteStore`, real
`GitWorkspaceHost.create` clone, deterministic in-memory
`ScriptedAgentHost`/`SteppingAgentHost`/`CompletingAgentHost` turn hosts,
full import binding verification, self-containment and changed-set
analysis) are reused from `coordinator-test-adjudication-v2.md` without
re-derivation. The file declares exactly ten named `test(...)` cases,
confirmed present in this session:

1. `initiatePlanning`
2. `submitOwnerPlan`
3. `acceptOwnerPlanRevision`
4. `runStep`
5. `runContinuousBoundedStepLimit`
6. `pauseResumeStopControl`
7. `manualProofHoldsAcceptance`
8. `durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas`
9. `integrationIntentFencesDispatchAndReconcilesObservedRef`
10. `unavailableVerificationStopsContinuousRunAndHoldsAcceptance`

## Clause map for criterion task-8a-c1

| Clause of task-8a-c1 | Committed source symbol(s) | Named test case(s) |
|---|---|---|
| `packages/factory-runtime` exports a `FactoryCoordinator` class | `src/index.ts`: `export * from "./factory-coordinator.js";` -> `src/factory-coordinator.ts`: `export class FactoryCoordinator` | all ten tests import `FactoryCoordinator` from `../src/factory-coordinator.ts` and instantiate it |
| Composes the committed `FactorySqliteStore`/journal, Git workspace host, Gate runner and pure coordinator helpers with an injected generic agent-turn host | `FactoryCoordinator` constructor `(store: FactorySqliteStore, workspace: GitWorkspaceHost, gate: GateRunner, agentHost: AgentTurnHost)`; helper bindings `deriveAcceptancePhase`, `nextIntegrationStep`, `parseJudgeReview`, `parsePlanSubmission` | `initiatePlanning` (constructor wiring asserted via real store/workspace/gate and scripted host); `runStep` (sealing, gate evidence, judge turn through the four collaborators); `durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas` (`ObservedPromotionWorkspace` over the real `GitWorkspaceHost`) |
| Drives plan | `initiatePlanning` | `initiatePlanning` |
| Owner plan submission | `submitOwnerPlan`, `parsePlanSubmission` | `submitOwnerPlan` (includes strict-shape rejections and one-shot guard) |
| Revision acceptance | `acceptOwnerPlanRevision` | `acceptOwnerPlanRevision` |
| Step | `runStep` | `runStep` |
| Retry | `runStep` attempt loop with `rejectionFeedback` and `maxAttempts` | `runStep` (attempt `t1#1` judge reject, bounded retry `t1#2` with rejection feedback in the worker prompt, `maxAttempts: 2`) |
| Bounded continuous run | `runContinuous`, `ContinuousStopReason` (`bound_reached`, positive-integer step bound) | `runContinuousBoundedStepLimit` |
| Pause/resume/stop | `requestControl`, `applyPendingControl`/`observeBoundary`, `matchExecution`, `startExecution`/`endExecution` | `pauseResumeStopControl` (foreign execution id and unknown control request rejected; pause/resume/stop at task boundaries) |
| Manual acceptance operation | `recordOwnerAcceptance` | `manualProofHoldsAcceptance` |
| Each fenced by expected journal sequence | `assertSequence`, `appendJournal`, `StaleSequenceError` (imported from `./store.ts`) | `initiatePlanning`, `submitOwnerPlan`, `acceptOwnerPlanRevision`, `pauseResumeStopControl` (`StaleSequenceError` with exact `currentSequence` and non-integer rejection) |
| Each fenced by host-issued execution ID | `matchExecution`, `startExecution`, `endExecution` | `initiatePlanning`, `submitOwnerPlan`, `pauseResumeStopControl` (execution-id mismatch rejection) |
| Holds tasks on manual/unavailable evidence | `acceptancePhase` (`deriveAcceptancePhase`), `runContinuous` stop reasons `acceptance_hold` and `unavailable_verification`, store unavailable-evidence acceptance guard | `manualProofHoldsAcceptance` (literal `acceptance_hold`, then owner acceptance and completion), `unavailableVerificationStopsContinuousRunAndHoldsAcceptance` (`unavailable_verification` stop, acceptance blocked) |
| Integrates only via the durable intent with the observed ref | `integrateStep` with `workspace.prepareIntegration`, `store.recordIntegrationIntent`, `workspace.promote`, `workspace.resultRevision`, `store.observeIntegrationRef`, `store.reconcileIntegration` | `durableIntentIntegrationCarriesTargetCandidateRevisionAndPromotesWithCas` (target `candidateRevision`, CAS with expected previous head, stale-evidence rejection), `integrationIntentFencesDispatchAndReconcilesObservedRef` (pending intent fences dispatch; `held`/`unexpected observed revision`/`integrated` reconciliation) |

Recorded conflict, carried over verbatim from the prior adjudication
(reused, not re-derived): the task instruction of the unavailable-check
clause phrases it as driving the `unavailable_verification` stop reason
"with acceptance_hold", while the committed test asserts
`stopReason "unavailable_verification"` with
`acceptancePhase === "gate_run"` (acceptance blocked by the store's
unavailable-evidence guard). The literal `acceptance_hold` clause is
separately covered by `manualProofHoldsAcceptance`. The prior record
flagged this wording difference for owner attention during manual
acceptance; it is restated here unchanged.

## Prior execution-attempt evidence (verbatim citation)

`packages/factory-runtime/test/execution-evidence/coordinator-suite-run-record.md`
(task task-8f7-exec-evidence-v1) is the cited prior execution-attempt
evidence. Its verbatim outcome statement:

````text
## Outcome: execution genuinely impossible in this environment

The collector `packages/factory-runtime/test/execution-evidence/collect.mjs`
exists and was read in full in this session, but it was NOT executed. No
command of any kind was run in this session.

Exact failure text for this session (verbatim, no fabrication):

```text
Command execution tool unavailable: this agent session exposes only read, ls, write and edit tools. No shell/exec capability is provided, so the evidence collector `node packages/factory-runtime/test/execution-evidence/collect.mjs` could not be run, and the underlying suite command `node --test test/*.test.mjs` (the registered `test` script of packages/factory-runtime) could not be run either. No stdout, no stderr and no exit code exists for this record. No per-file executed pass/fail counts exist; none are stated. Nothing was fabricated. Additionally, no git tool is available in this session, so this record file is written to the worktree but not committed by this agent; the host performs the commit during acceptance/integration, per the task framing.
```
````

Plain statement: factory worker sessions have no command-execution
capability. They receive only the restricted Pi tool surface (read/ls and,
for Workers, write/edit within their task scope) plus prompt input; no
shell, no test runner and no arbitrary process execution. Consequently no
executed-check evidence exists inside the factory, and none is claimed by
this record. The only check execution path is the owner-approved Gate
runner executed by the trusted host, and the only genuine suite-execution
evidence path is the owner-side collector below.

## Manual proof status and the single owner-side command

Criterion `task-8a-c1` carries owner-side manual proof
(`"proof": {"kind": "manual"}`) and remains held pending owner execution.
This record does not mark it passed and does not simulate it.

The single owner-side command that produces the execution evidence, run
from the repository root:

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

The collector internally runs the package suite with `node --test test`
from `packages/factory-runtime`, which discovers and executes every
`*.test.mjs` file in that directory — including the new coordinator test
file `packages/factory-runtime/test/factory-coordinator.test.mjs` added by
task task-8h1-coord-suite-v1 — and regenerates the bounded captured
artifacts (`01-environment.md`, `02-toolchain.md`, `03-build.md`,
`04-suite.md`) in this evidence directory. The per-file declaration table
in `coordinator-suite-run-record.md` predates that file and its totals do
not include the ten coordinator tests; the collector run covers them.

## Non-claims

- No test, build, typecheck, collector or suite result is claimed or
  implied; no command output exists for this record because none was
  observed.
- No executed-check evidence is fabricated; the criterion stays held as
  manual proof pending the owner command above.
- No source file, test file or existing evidence file is modified; this
  file is the only addition, within the allowed path
  `packages/factory-runtime/test/execution-evidence/17-coordinator-final-adjudication.md`.