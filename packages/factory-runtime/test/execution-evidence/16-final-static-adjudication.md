# 16 — Final static adjudication record (criteria 10–14)

This record maps criteria 10 through 14 to committed implementation artifacts.
It was produced by reading the committed source and test tree only. No command
was executed in the session that authored this record, and this record makes no
claim that any verification command has been run.

## Criterion 10 — Approved-Command Gate with fail-closed unavailable mapping

Committed artifacts, verified by reading:

- `packages/factory-runtime/src/gate.ts`
  - `ApprovedCommandRegistration` / `ApprovedCommand`: host-defined registry
    entries with an `argv` array; `validateRegistration` rejects registrations
    whose executable is not an absolute path ("relative paths and shell
    shortcuts are never executed").
  - `GateRunner.registerCommand` / `GateRunner.registeredCheckIds`: immutable
    approved-command registry; duplicate IDs are rejected.
  - `GateRunner.run`: unknown check IDs resolve to `outcome: "unavailable"`
    with the detail "unknown check id; model-supplied commands and manual
    criteria are never executed"; timeout, `ENOENT` (missing executable),
    oversized output (`maxBuffer`), inspection-checkout mutation
    (`inspectionIsDirty`) and unknown revisions all map to `unavailable` via
    the private `unavailable(...)` helper. Only a zero exit on a clean
    inspection checkout returns `passed`; nonzero process exit returns `failed`.
  - `GateRunner.runAll`: deduplicated check IDs within one request batch.
  - `minimalEnvironment` / `MINIMAL_ENV_KEYS`: bounded inherited environment.
- Gate tests: `packages/factory-runtime/test/gate.test.mjs`
  - Test cases covering absolute-executable enforcement and immutable
    registry, unknown check IDs and model-supplied command strings resolving to
    `unavailable` without execution, timed-out checks resolving to
    `unavailable`, missing executable resolving to `unavailable`, oversized
    output resolving to `unavailable`, checkout-mutating checks resolving to
    `unavailable`, and nonzero exit resolving to `failed`.

## Criterion 11 — Journaled owner acceptance with acceptance_hold and integration gating

Committed artifacts, verified by reading:

- `packages/factory-runtime/src/types.ts`
  - `CheckDefinition` with `kind: "command" | "manual"`; `OwnerAcceptance`.
- `packages/factory-runtime/src/journal.ts`
  - `FactoryEvent` union includes `{ kind: "owner_acceptance_recorded"; taskId; attemptId; revision }`;
    journaled state field `acceptances: Record<string, OwnerAcceptance>` in
    `FabricState`.
  - `applyOwnerAcceptanceRecorded`: fail-closed acceptance — requires the
    current attempt, a sealed candidate matching the revision, no non-passed
    evidence, and passed evidence for every command check bound to the
    acceptance revision.
  - `applyIntegrationIntentRecorded`: integration is gated — a `manual` check
    without a matching `state.acceptances` entry throws "missing owner
    acceptance for manual check", and non-passed evidence blocks the intent.
- `packages/factory-runtime/src/coordinator.ts`
  - `AcceptancePhase` includes `"acceptance_hold"`;
    `deriveAcceptancePhase` returns `acceptance_hold` when manual criteria are
    present and no acceptance is bound to the candidate revision, and only
    returns `integration_ready` when command checks passed and manual
    acceptance is bound.
- Acceptance test: `packages/factory-runtime/test/acceptance.test.mjs`
  - Journaled acceptance events, revision binding, fail-closed behavior and
    integration gating exercised against `FactoryJournal` / `replayJournal`.
  - Additionally run standalone via the package script `test:acceptance`
    (`node --test test/acceptance.test.mjs`) declared in
    `packages/factory-runtime/package.json`.

## Criterion 12 — Journaled replan proposal with dispatch blocking and attempted-contract immutability

Committed artifacts, verified by reading:

- `packages/factory-runtime/src/journal.ts`
  - `FactoryEvent` union includes `replan_proposed`, `replan_accepted` and
    `replan_discarded`; journaled state field `replanProposal: TaskNode[] | null`.
  - `applyReplanProposed` / `validateReplanTasks`: only one pending proposal at
    a time; proposed tasks are validated with `validateTaskNode`,
    `assertNeverStarted` and `validateDependencyGraph`.
  - Dispatch blocking: `applyAttemptStarted` throws "dispatch is blocked while
    a replan proposal is pending" when `state.replanProposal !== null`.
  - Attempted-contract immutability: `assertNeverStarted` throws
    `attempted task contract "<id>" is immutable` for any task with
    `attemptCount > 0` or a current/last attempt; the same guard appears in
    `applyTasksRevised`.
  - `proposeReplan`: emits a replan proposal when a task is `failed` with
    `attemptCount === node.maxAttempts` (exhausted attempts).
- Pipeline test: `packages/factory-runtime/test/replan.test.mjs`
  - Journaled replan proposal, accept/discard, dispatch blocking while pending
    and immutability of attempted contracts.
  - The end-to-end fixture `packages/factory-runtime/test/e2e-pipeline.test.mjs`
    also imports and exercises `proposeReplan` from `../src/journal.ts`
    against a real temporary Git repository and `FactorySqliteStore`.

## Criterion 13 — Multi-model registry and shared inference admission scheduler

Committed artifacts, verified by reading:

- Multi-model registry: `packages/core/src/model-registry.ts`
  - `MODEL_REGISTRY_ROLES` (`director`, `judge`, `researcher`, `worker`),
    `ModelRegistry` with `register` / `unregister` / `list` / `resolve`,
    priority ordering, duplicate detection and mandatory `EndpointValidator`
    endpoint verification for every entry.
- Admission scheduler: `packages/core/src/inference-admission.ts`
  - `InferenceAdmissionScheduler` with per-server `AdmissionServerConfig`
    (id, url, capacity, optional `modelIds`), `submit` returning
    `AdmissionDecisionAdmitted` / `AdmissionDecisionWaiting`, pinned-request
    handling (a pinned request waits on its server instead of switching),
    `release`, `snapshot`, token-budget accounting
    (`AdmissionBudgetError`) and endpoint validation through `EndpointValidator`.
- Provider-side enforcement: `packages/local-openai-provider/src/local-openai-provider.ts`
  - `LocalOpenAIAdmissionScheduler` interface and `LocalOpenAIProviderOptions.admission`;
    `LocalOpenAIProvider.send` calls `acquireAdmission` (submit, then poll
    `snapshot().waiting` with abort support) and releases in a `finally` block,
    so inference only proceeds through the scheduler.
- Desktop shared admission host: `apps/desktop/src/main/admission.ts`
  - `reconfigureAdmission`, `sharedAdmissionScheduler`, `runAdmitted` build a
    process-wide `InferenceAdmissionScheduler` validated by
    `normalizeLocalOpenAIBaseUrl`, refusing reconfiguration while non-quiescent.
  - `apps/desktop/src/main/factory-execution.ts` wires Factory inference
    through the shared scheduler by constructing `LocalOpenAIProvider` with
    `admission: sharedAdmissionScheduler()`, so Agent-side and Factory-side
    requests share one admission path.

## Criterion 14 — Owner-side verification commands (manual execution)

Typecheck, build and test verification is owner-side manual execution. No
command was executed by the author of this record, and this record does not
claim any execution. The owner runs the following commands from the
repository root (verbatim, as declared in the root `package.json` scripts):

```
npm run typecheck
npm run build
npm test
```

The committed end-to-end suite entry file for the owner to run is
`packages/factory-runtime/test/e2e-pipeline.test.mjs` (the package `test`
script in `packages/factory-runtime/package.json` is
`node --test test/*.test.mjs`, which includes this e2e file together with the
other committed factory-runtime suites: `factory-runtime.test.mjs`,
`gate.test.mjs`, `acceptance.test.mjs`, `coordinator.test.mjs`,
`pipeline-integration.test.mjs` and `replan.test.mjs`).