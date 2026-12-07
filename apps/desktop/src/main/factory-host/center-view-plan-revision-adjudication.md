# Adjudication record: Factory center view and plan-revision owner adjudication (task-8r4y-final-v1)

This record adjudicates criteria `criterion-8r4a` and `criterion-8r4b` against the
committed Factory center view chain by static inspection of the repository. Every
clause cites an exact repository path and the inspected symbol names. No test,
typecheck or build was executed as part of producing this record and none is
claimed. Final proof for both criteria is retained as owner-side manual
verification; this record does not convert, weaken or replace it.

## Inspected artifacts

- `packages/factory-runtime/src/factory-coordinator.ts`
- `packages/factory-runtime/src/journal.ts`
- `packages/factory-runtime/src/documents.ts`
- `apps/desktop/src/main/factory-host/factory-host-service.ts`
- `apps/desktop/src/main/factory-host/index.ts`
- `apps/desktop/src/main/index.ts`
- `apps/desktop/src/preload/index.ts`
- `apps/desktop/src/renderer/src/factory/FactoryCenter.tsx`
- `apps/desktop/src/renderer/src/factory/factory-ipc.ts`
- `apps/desktop/src/renderer/src/global.d.ts`

## Domain foundation cited by both criteria

`packages/factory-runtime/src/factory-coordinator.ts` implements
`FactoryCoordinator.proposeOwnerPlanRevision(executionId, runId, plan, expectedSequence)`:

- It requires an active matching execution (`matchExecution`) and a created planning
  configuration, and refuses when no plan exists yet (`submitOwnerPlan` remains the
  once-only initial submission) or a revision is already pending.
- Never-started-only immutability: for every proposed task id that already exists, the
  coordinator reads the projected `TaskState` and rejects the proposal unless
  `existing.status === "queued"` with `existing.attemptCount === 0`,
  `existing.currentAttemptId === null`, `existing.lastAttemptId === null` and no sealed
  candidate for that task in `state.candidates` (error text: "attempted task IDs and
  contracts are immutable"). Tasks are revalidated with `validateTaskNode` against the
  run's known check ids and the merged graph with `validateDependencyGraph`.
- Journaled: the accepted proposal is appended as a `replan_proposed` event through
  `appendJournal` (optimistic sequence check via `assertSequence` and
  `FactorySqliteStore.append`). In `packages/factory-runtime/src/journal.ts`,
  `applyReplanProposed` revalidates the same invariants (`assertNeverStarted`,
  `validateReplanTasks`) at replay time and sets `state.replanProposal`.
- Blocking dispatch until accepted or discarded: `FactoryCoordinator.runStep` and
  `FactoryCoordinator.integrateStep` throw "dispatch is blocked while a plan revision
  proposal is pending" when `state.replanProposal !== null`; `runContinuous` finishes
  with `stopReason: "blocked"`; and `applyAttemptStarted` in `journal.ts` throws
  "dispatch is blocked while a replan proposal is pending" if an attempt is journaled
  while a proposal is pending. The block clears only on `replan_accepted`
  (`acceptOwnerPlanRevision` / `applyReplanAccepted`) or `replan_discarded`
  (`applyReplanDiscarded`). Observed gap, flagged rather than silently resolved: the
  journal supports `replan_discarded`, but no coordinator, host-service or IPC method
  currently appends it; the exposed resolution path is acceptance only.

## criterion-8r4a

The center view provides objective, document references, task tree, verification,
owner decisions, a Director composer and creation/editing of never-started tasks via
the existing owner-plan/revision commands; the checks editor is restricted to the
pre-planning phase.

Inspected files, symbols and observed behavior per clause:

- **Coordinator proposal operation** — see the domain foundation section above
  (`packages/factory-runtime/src/factory-coordinator.ts`,
  `FactoryCoordinator.proposeOwnerPlanRevision` / `acceptOwnerPlanRevision`;
  `packages/factory-runtime/src/journal.ts`, `applyReplanProposed`,
  `applyReplanAccepted`, `applyReplanDiscarded`, `applyAttemptStarted`).
- **Objective** — `apps/desktop/src/renderer/src/factory/FactoryCenter.tsx` renders
  `run.objective` (from `FactoryRunSnapshot.objective`) in the "Objective" section; the
  snapshot is produced by `FactoryHostService.listRunSnapshots` in
  `apps/desktop/src/main/factory-host/factory-host-service.ts` from the durable store
  and reached through `window.kripl.factoryListRuns` (`apps/desktop/src/preload/index.ts`,
  IPC channel `kripl:factory-runs`, handler `IPC.factoryRuns` in
  `apps/desktop/src/main/index.ts`).
- **Immutable document references** — `FactoryCenter.refresh` calls
  `window.kripl.factoryListDocuments(runId)` (preload `factoryListDocuments`, IPC
  channel `kripl:factory-documents`, handler `IPC.factoryDocuments` in
  `apps/desktop/src/main/index.ts`), which is read-only:
  `FactoryHostService.listRunDocuments` in `apps/desktop/src/main/factory-host/factory-host-service.ts`
  only enumerates and maps `FactoryDocumentStore.listDocuments`
  (`packages/factory-runtime/src/documents.ts`, content addressed by SHA-256 digest with
  manifest validation in `validateRecord`). The center renders each document as an
  immutable row (name, role, format, size, digest in the row title) with no edit or
  re-import action.
- **Task tree** — `FactoryCenter.taskRows` computes each task's depth from its
  `dependsOn` edges (`depthOf`, cycle-safe with a `seen` set) and renders rows with
  `marginLeft: depth * 14`, over `FactoryRunSnapshot.tasks` produced by
  `FactoryHostService.listRunSnapshots`.
- **Verification** — task rows display `checks: <checkIds>` and attempt counts from the
  journaled task state; the "Approved checks" section lists each `FactoryApprovedCheckRecord`
  (id, full argv, timeout, description on hover) via `window.kripl.factoryListApprovedChecks`
  (`FactoryHostService.listApprovedChecks` in
  `apps/desktop/src/main/factory-host/factory-host-service.ts`, backed by the durable
  approved-check registry in `apps/desktop/src/main/factory-host/check-approvals.ts`).
- **Owner decisions** — the "Owner decisions" section is driven by
  `window.kripl.factoryOwnerDecisions(runId)` (`FactoryHostService.getOwnerDecisions` in
  `apps/desktop/src/main/factory-host/factory-host-service.ts`), which derives
  `acceptanceHoldTasks` from `deriveAcceptancePhase`
  (`packages/factory-runtime/src/coordinator.ts`) and `pendingPlanRevision` from
  `state.replanProposal`; the section renders only when the snapshot actually contains
  pending items (`hasOwnerPrompts` in `FactoryCenter.tsx`).
- **Director composer** — the bottom `factory-director` input with
  `parseDirectorCommand` and `sendDirectorCommand` in `FactoryCenter.tsx` accepts only
  the enumerated commands `run [steps] | step [task] | retry <task> | pause | resume |
  stop | accept <task> | plan <mode>` and dispatches each to the corresponding typed
  preload method (`factoryRun`, `factoryStep`, `factoryRetry`, `factoryControl`,
  `factoryAcceptTask`, `factoryPlan`); no free-form command text is executed anywhere.
- **Creation/editing of never-started tasks via the existing owner-plan/revision commands** —
  `FactoryTaskEditor` in `FactoryCenter.tsx` collects id, title, instruction, write scope,
  dependencies, check ids and bounded attempts; `submitTaskEditor` routes through the
  existing commands only: `window.kripl.factorySubmitOwnerPlan` when the run has no tasks
  yet, otherwise `window.kripl.factoryProposeOwnerPlanRevision` (preload
  `factoryProposeOwnerPlanRevision`, IPC channel `kripl:factory-propose-owner-plan-revision`,
  handler `IPC.factoryProposeOwnerPlanRevision` in `apps/desktop/src/main/index.ts`,
  host method `FactoryHostService.proposeOwnerPlanRevision` in
  `apps/desktop/src/main/factory-host/factory-host-service.ts` which fences via
  `requireActiveExecution(runId, executionId)` and `assertSequence` before delegating to
  the coordinator). The per-task "Edit" action is rendered only when `taskIsEditable(task)`
  holds (`status === "queued" && attemptCount === 0 && currentAttemptId === null`),
  matching the coordinator's never-started-only rule. No alternate task storage or
  validator is introduced.
- **Checks editor restricted to the pre-planning phase** — in `FactoryCenter.tsx` the
  entire "Approved checks" section, including its plus action and `FactoryCheckEditor`,
  is rendered only inside the `!run.planned` branch. The restriction is enforced again
  in the main process: `FactoryHostService.registerApprovedCheck` in
  `apps/desktop/src/main/factory-host/factory-host-service.ts` throws "the approved check
  registry of run ... is immutable after planning" whenever the store state has a
  `config` or any task, both before and after the native confirmation dialog.
- **Read-only document listing over IPC** — `window.kripl.factoryListDocuments` is a
  single-argument read-only invoke of `kripl:factory-documents`; it accepts only a bounded
  run id and returns `FactoryRunDocumentListing` metadata, with no path import, no command
  execution and no document content mutation on this channel.

Adjudication: every clause maps to specific committed code artifacts. Manual proof for
criterion-8r4a is retained as owner-side manual verification.

## criterion-8r4b

Owner acceptance, crash recovery and plan-revision prompts are driven exclusively by
real main-process state, including a plan revision existing before the prompt shows,
with no fabricated status or telemetry.

Inspected files, symbols and observed behavior per clause:

- **All prompt data crosses IPC from the main process only** — `FactoryCenter.refresh`
  in `apps/desktop/src/renderer/src/factory/FactoryCenter.tsx` obtains every displayed
  state item through typed preload calls: `factoryListRuns`, `factoryListDocuments`,
  `factoryListApprovedChecks`, `factoryOwnerDecisions`, `factoryExecutionActivity`,
  `factoryRecoveryStatus`. The renderer holds no local model of run or execution state;
  each poll replaces it with the main-process snapshot.
- **Acceptance prompt** — rendered only for entries of
  `decisions.acceptanceHoldTasks`, produced by `FactoryHostService.getOwnerDecisions`
  (`apps/desktop/src/main/factory-host/factory-host-service.ts`) from the durable store
  state and `deriveAcceptancePhase` (`packages/factory-runtime/src/coordinator.ts`): a
  hold exists only when a current attempt has a sealed candidate and the derived phase is
  `acceptance_hold`. The "Accept task" action calls `factoryAcceptTask`, served by
  `FactoryCoordinator.recordOwnerAcceptance` (`packages/factory-runtime/src/factory-coordinator.ts`),
  which refuses interrupted runs and binds acceptance only to a sealed candidate revision.
- **Crash recovery prompt** — rendered only when `recovery.interruptedRuns.length > 0`
  (`recovery` from `factoryRecoveryStatus`), served by
  `FactoryHostService.scanInterruptedRuns` (`apps/desktop/src/main/factory-host/factory-host-service.ts`)
  over `FactoryStartupRecovery.scan` (`apps/desktop/src/main/factory-host/startup-recovery.ts`),
  which reports only runs actually flagged interrupted in the durable store. The "Recover"
  action calls `factoryRecoverRun` -> `FactoryHostService.recoverRun`, which refuses runs
  that are neither interrupted nor quarantined.
- **Plan-revision prompt exists only after a plan revision actually exists** — the prompt
  renders only when `decisions.pendingPlanRevision !== null`, which
  `FactoryHostService.getOwnerDecisions` sets only when the projected store state has
  `state.replanProposal !== null`. `state.replanProposal` becomes non-null only through
  `applyReplanProposed` (`packages/factory-runtime/src/journal.ts`) after a
  `replan_proposed` event was durably journaled by
  `FactoryCoordinator.proposeOwnerPlanRevision`
  (`packages/factory-runtime/src/factory-coordinator.ts`). Ordering is therefore
  structural: a revision must exist in the journal before the prompt can appear, and the
  "Accept revision" action (`factoryAcceptPlanRevision` ->
  `FactoryCoordinator.acceptOwnerPlanRevision`) refuses with "no plan revision is pending"
  if no proposal exists at click time. The same fact is mirrored from real state in
  `FactoryRunSnapshot.pendingPlanRevision` (`listRunSnapshots`).
- **No fabricated status or telemetry** — the execution meta line and busy indicator are
  derived from `FactoryExecutionActivity` produced by
  `FactoryHostService.getExecutionActivity` (`apps/desktop/src/main/factory-host/factory-host-service.ts`):
  `executionId` and `control` come from the actual `activeExecution` ref and the
  `FactoryExecutionController` snapshot (`apps/desktop/src/main/factory-host/execution-control.ts`),
  `quarantined` from the controller, and `activeTurns`/`lastTurn` are recorded only by
  `PiAgentTurnHost.runTurn` around a real `PiFactoryAgentHost.runTurn` invocation
  (`started`/`completed`/`failed` events). Unknown values are rendered as absent
  (`executionId: null`, `control: null`), never synthesized. Command result notes in
  `FactoryCenter.tsx` interpolate only returned result fields (stop reasons, phases,
  revisions, accepted task ids); error notes interpolate only thrown error messages. No
  raw inter-agent messages, private prompts or model reasoning are projected.
- **Fencing of every prompt action** — all mutating commands carry the real
  `executionId` and `expectedSequence`: `FactoryHostService.requireActiveExecution` and
  `assertSequence` reject stale or mismatched refs (`StaleSequenceError` in
  `packages/factory-runtime/src/store.ts`), and the main-process handlers in
  `apps/desktop/src/main/index.ts` validate inputs with `factoryRef`,
  `factorySequence`, `factoryText` and `factoryRecord` before reaching the host service.

Adjudication: every clause maps to specific committed code artifacts; the plan-revision
prompt is structurally downstream of a journaled revision. Manual proof for
criterion-8r4b is retained as owner-side manual verification.

## Decision

Both criteria adjudicate as satisfied at the source level by the committed
implementation chain `packages/factory-runtime/src/factory-coordinator.ts` ->
`apps/desktop/src/main/factory-host/factory-host-service.ts` ->
`apps/desktop/src/main/index.ts` -> `apps/desktop/src/preload/index.ts` ->
`apps/desktop/src/renderer/src/factory/FactoryCenter.tsx`. Final proof remains
owner-side manual verification for both criteria; this record claims no executed checks.

## Limitations

- This adjudication is static. No test, typecheck or build was run, and the manual
  criteria are not converted to automated proof here.
- Plan-revision discard: `replan_discarded` is applied by the journal
  (`applyReplanDiscarded` in `packages/factory-runtime/src/journal.ts`) but is not
  exposed by any coordinator, host-service or IPC method in the committed tree; the
  dispatch block therefore clears today only via acceptance. Flagged as an observation,
  not silently resolved.
- The desktop `factoryProposeOwnerPlanRevision` IPC handler validates the request shape
  and delegates plan content validation to the strict
  `parsePlanSubmission`/`validateTaskNode` pipeline; renderer-side `parseTaskDraft`
  checks are convenience only and the domain rules remain authoritative.