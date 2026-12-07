# Adjudication record: desktop factory host criteria 18-23 (task-7r-final-v2)

This record adjudicates criteria 18-23 against committed source artifacts only. It
cites code, walkthrough tests and the owner-side verification command. It does not
claim that any test, typecheck or build was executed; execution remains with the
owner-side command and the host acceptance. No criterion is weakened, re-scoped or
converted to automated proof by this record; every criterion stays a manual proof
criterion whose evidence is produced by running the owner-side command and inspecting
its verbatim output.

## Walkthrough test integrity (verified against the committed tree)

Both walkthrough test files exist and reference real committed modules:

- `apps/desktop/test/factory-host-control-walkthrough.test.mjs` esbuild-bundles and
  loads `apps/desktop/src/main/factory-host/factory-host-service.ts`,
  `.../execution-control.ts`, `.../startup-recovery.ts`, `@kripl/factory-runtime`
  (`FactorySqliteStore`, `GitWorkspaceHost`, `FactoryCoordinator`, `GateRunner`) and
  `@kripl/pi-adapter` (`UnconfirmedTerminationError`, defined in
  `packages/pi-adapter/src/rpc-process.ts`). Every imported export exists in the
  committed sources, and every asserted error fragment
  (`does not match the active execution`, `already paused`, `dispatch is not allowed`,
  `lock of run ... is retained`, `quarantined`, `unconfirmed`,
  `flagged interrupted and requires explicit host recovery before new work`) exists in
  the committed implementation.
- `apps/desktop/test/factory-host-surface-walkthrough.test.mjs` esbuild-bundles and
  loads `.../factory-host-service.ts`, `apps/desktop/src/main/admission.ts`
  (`reconfigureAdmission`, `runAdmitted`, `sharedAdmissionScheduler`),
  `apps/desktop/src/main/factory-execution.ts` (`runFactoryInferenceTurn`,
  `factoryAdmissionSnapshot`) and `@kripl/factory-runtime`. It reads the committed
  `apps/desktop/src/preload/index.ts` and `apps/desktop/src/main/index.ts` as text and
  asserts the exact factory channel set
  (`kripl:factory-start-execution`, `kripl:factory-end-execution`,
  `kripl:factory-plan`, `kripl:factory-submit-owner-plan`,
  `kripl:factory-accept-plan-revision`, `kripl:factory-step`, `kripl:factory-retry`,
  `kripl:factory-run`, `kripl:factory-control`, `kripl:factory-accept-task`,
  `kripl:factory-register-check`, `kripl:factory-recovery-status`,
  `kripl:factory-recover-run`, `kripl:factory-handoff`). Both the main-process `IPC`
  table and the preload `IPC` table commit exactly these fourteen `kripl:factory-*`
  channels and no others; the handler validation strings the test looks for
  (`Invalid planning mode.`, `Invalid execution control request.`, `Invalid check argv.`,
  `Invalid check timeout.`, `Invalid continuous run step bound.`,
  `Handoff checkout must be an opened or known project directory.`,
  `allowed.add(pathKey(workspace.path))`,
  `requireDesktopStateStore().snapshot().recentProjects`,
  `factorySequence(record.expectedSequence)`) are present in the committed
  `apps/desktop/src/main/index.ts`; the `contextIsolation: true` /
  `nodeIntegration: false` / `sandbox: true` pair appears exactly twice (main window
  and tray menu window) and the preload exposes a single
  `contextBridge.exposeInMainWorld("kripl", api)` with no `child_process`,
  `shell.openExternal` or credential-shaped identifier.

## Runner and test-name template consistency

The single owner-side verification command is:

```text
node apps/desktop/verify-owner-proof.mjs
```

`apps/desktop/verify-owner-proof.mjs` is consistent with the committed tree:

- Step commands: `npm run build:packages` (root `package.json` script exists and
  builds `@kripl/factory-runtime`, `@kripl/pi-adapter` and the other workspace
  packages the walkthrough tests require at `packages/*/dist/index.js`),
  `npm run typecheck --workspace @kripl/desktop`,
  `npm run build --workspace @kripl/desktop` and
  `npm test --workspace @kripl/desktop` — all four map to scripts committed in
  `apps/desktop/package.json` (`typecheck`, `build`, `test`) and the root workspace.
  The desktop `test` script (`node --test test/*.test.mjs`) matches both walkthrough
  file names.
- The runner's per-criterion name template strings for criteria 18-23 are
  character-identical to the committed `test(...)` names in the two walkthrough files
  and mapped to the correct file (18/21/22/23 to
  `factory-host-surface-walkthrough.test.mjs`, 19/20 to
  `factory-host-control-walkthrough.test.mjs`). The runner fails closed: missing test
  files, a non-zero step exit or a criterion name not found verbatim in the test output
  all produce an overall FAIL.

## Criterion adjudication

### Criterion 18 — narrow typed preload surface, no arbitrary command/path/credentials, isolation unchanged

Source artifacts:

- `apps/desktop/src/preload/index.ts`: fourteen typed `factory*` API entries, each a
  fixed-channel `ipcRenderer.invoke` with a typed command interface
  (`FactoryExecutionCommand`, `FactoryPlanCommand`, `FactoryControlCommand` restricted
  to `pause | resume | stop`, `FactoryCheckCommand`, `FactoryHandoffCommand`); no
  generic invoke, no file import, no credentials; single `exposeInMainWorld`.
- `apps/desktop/src/main/index.ts`: the `factory*` handlers validate every field via
  `factoryText`/`factoryRecord`/`factoryRef`/`factorySequence`; the handoff handler
  admits only `checkoutPath` values equal to the opened workspace or a known recent
  project; the main process imports no `node:child_process`.
- Renderer isolation: both `new BrowserWindow` sites keep
  `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.

Named walkthrough test: `factory-host-surface-walkthrough.test.mjs`,
`criterion-18: typed factory IPC surface accepts only bounded enumerated commands,
exposes no arbitrary command, path import or credentials, and renderer isolation
options stay unchanged`.

Owner-side command: `node apps/desktop/verify-owner-proof.mjs`.

Adjudication: the criterion maps to committed artifacts; manual proof remains manual.

### Criterion 19 — execution-ID-fenced pause/stop/cancel at safe boundaries after confirmed termination

Source artifacts:

- `apps/desktop/src/main/factory-host/factory-host-service.ts`: `control` validates the
  request, requires the active execution ref to match (`requireActiveExecution`),
  requires a registered fenced controller and asserts the journal sequence before any
  control mutation.
- `apps/desktop/src/main/factory-host/execution-control.ts`: `requireRecord` rejects any
  ref whose `executionId` differs from the active execution; while `activeAttempts > 0`
  a pause/stop is stored as `pendingControl` and applied only in `endAttempt` after the
  attempts reach zero; `confirmTermination` gates every transition and
  `markUnconfirmed` quarantines the run and retains the execution lock on unconfirmed
  or timed-out termination.
- `FactoryTurnFencing` in `factory-host-service.ts` terminates live fenced turns and
  awaits their settlement before confirmation.

Named walkthrough test: `factory-host-control-walkthrough.test.mjs`,
`criterion-19: fenced execution control fences stale ids, holds pause and stop to task
boundaries and quarantines unconfirmed termination`.

Owner-side command: `node apps/desktop/verify-owner-proof.mjs`.

Adjudication: the criterion maps to committed artifacts; manual proof remains manual.

### Criterion 20 — post-crash startup recovery, termination confirmation, worktree/intent inspection, dispatch refusal until reconciled

Source artifacts:

- `apps/desktop/src/main/factory-host/lifecycle.ts`: `markNonFinishedRunsInterrupted`
  persists the interrupted flag on the shutdown path, invoked from `app.on("before-quit")`
  in `apps/desktop/src/main/index.ts`.
- `apps/desktop/src/main/factory-host/startup-recovery.ts`: `FactoryStartupRecovery.scan`
  reports interrupted runs with uncertain reservations; `recoverRun` confirms prior
  worker termination through the termination port, inspects attempt worktrees against
  `git worktree list --porcelain`, reconciles durable integration intents against the
  observed result ref and clears the interrupted flag only when there are no blockers.
- `apps/desktop/src/main/factory-host/factory-host-service.ts`: the constructor starts
  automatic startup recovery and every public operation awaits
  `ensureStartupReconciled`; `scanInterruptedRuns`/`recoverRun` expose the reports;
  dispatch remains fenced while a run is interrupted or quarantined.
- Refusal is enforced downstream: `FactoryCoordinator.runStep` in
  `packages/factory-runtime/src/factory-coordinator.ts` rejects interrupted runs before
  any turn, and `FactorySqliteStore.reserveTokens` in
  `packages/factory-runtime/src/store.ts` refuses new reservations while an uncertain
  reservation or pending integration intent exists.

Named walkthrough test: `factory-host-control-walkthrough.test.mjs`,
`criterion-20: startup recovery reports interrupted runs, reconciles worktrees and
integration intents and refuses dispatch until reconciliation completes`.

Owner-side command: `node apps/desktop/verify-owner-proof.mjs`.

Adjudication: the criterion maps to committed artifacts; manual proof remains manual.

### Criterion 21 — owner-approved check registration with native selection and full-invocation confirmation, fail-closed on denial, never model-supplied commands

Source artifacts:

- `apps/desktop/src/main/factory-host/factory-host-service.ts`:
  `registerApprovedCheck` bounds and validates the definition, rejects after planning,
  fails closed when the effective permission policy denies shell execution, requires a
  natively selected executable matching the proposed argv head, requires confirmation of
  the full invocation (id, complete argv, description, timeout) and re-checks the
  sequence and registry state after confirmation.
- `apps/desktop/src/main/factory-host/check-approvals.ts`: durable journal stores only
  a validated `CheckDefinition` (argv array, no `command`/`commandLine` field) and
  revalidates on every read and append.
- `apps/desktop/src/main/factory-host/native-dialogs.ts` and
  `apps/desktop/src/main/index.ts` (`kripl:factory-register-check` handler bounds argv
  and timeout; no child-process import anywhere in the main process). Execution of an
  approved check happens only in the committed `GateRunner`
  (`packages/factory-runtime/src/gate.ts`) against registered absolute argv, never from
  model text.

Named walkthrough test: `factory-host-surface-walkthrough.test.mjs`,
`criterion-21: owner-approved check registration requires native selection and
full-invocation confirmation, fails closed on native-approval or policy denial and
never executes model-supplied command text`.

Owner-side command: `node apps/desktop/verify-owner-proof.mjs`.

Adjudication: the criterion maps to committed artifacts; manual proof remains manual.

### Criterion 22 — explicit-owner handoff of integrated candidates, no implicit checkout modification, no main merge, no publication

Source artifacts:

- `apps/desktop/src/main/factory-host/factory-host-service.ts`:
  `handoffIntegratedTask` requires an active execution ref, an integrated task with a
  sealed candidate and a non-interrupted run, refuses on a dirty relevant checkout, and
  copies only after explicit `confirmHandoff` with a re-checked sequence and unchanged
  task state.
- `apps/desktop/src/main/factory-host/checkout-handoff.ts`: `assertGitWorktree` refuses
  non-worktree targets; `dirtyCheckoutFiles` inspects only the candidate's files;
  `copyFilesIntoCheckout` copies only normalized relative paths present in the sealed
  revision and refuses any target escaping the checkout. It performs no merge, no ref
  update and no remote operation.
- `apps/desktop/src/main/index.ts`: `kripl:factory-handoff` restricts `checkoutPath` to
  the opened workspace or a known recent project directory.

Named walkthrough test: `factory-host-surface-walkthrough.test.mjs`,
`criterion-22: handoff of an integrated candidate requires explicit owner
confirmation, is path-scoped and never implicitly modifies the user checkout, merges to
main or publishes`.

Owner-side command: `node apps/desktop/verify-owner-proof.mjs`.

Adjudication: the criterion maps to committed artifacts; manual proof remains manual.

### Criterion 23 — ordinary Agent admission unchanged and serialized; desktop typecheck, build and tests pass

Source artifacts:

- `apps/desktop/src/main/index.ts`: the `agentStart` handler validates with
  `isAgentStartRequest`, validates the local model, calls `reconfigureAdmission` and
  constructs the `PiAgentRuntime` exactly as before; the `agentSend` handler keeps
  `runAdmitted(activeAgentModel?.modelId ?? "", () => agent.send({ text: message }))`.
- `apps/desktop/src/main/admission.ts` and `apps/desktop/src/main/factory-execution.ts`:
  the shared `InferenceAdmissionScheduler` (capacity one per endpoint) is the single
  admission point for ordinary agent inference, session title generation, factory
  inference turns and `PiAgentTurnHost` factory turns in `factory-host-service.ts`
  (`runAdmitted`).
- `apps/desktop/package.json` commits the `typecheck`, `build` and `test` scripts the
  owner-side runner invokes; the root `package.json` commits `build:packages`.

Named walkthrough test: `factory-host-surface-walkthrough.test.mjs`,
`criterion-23: ordinary Agent start and send stay serialized through the shared
admission and are unchanged alongside Factory inference`.

Owner-side command: `node apps/desktop/verify-owner-proof.mjs` (its
`build-packages`, `desktop-typecheck`, `desktop-build` and `desktop-test` steps
produce the pass evidence for the typecheck/build/test clause; the runner reports each
step's verbatim exit status and fails the overall run if any step or criterion line is
missing).

Adjudication: the criterion maps to committed artifacts. This record does not claim the
commands pass; the pass/fail outcome is established solely by running the owner-side
command.

## Decision

ACCEPT at the source level: all six criteria map to specific committed code artifacts,
both walkthrough tests reference real committed modules and the exact committed channel
set, and the runner script and its criterion-name template are consistent with the
committed desktop package scripts and test file names. No walkthrough test, runner or
template file was modified by this task.

## Limitations

- This adjudication is static. No tests, typecheck or build were executed as part of
  producing this record, and none is claimed. The manual proof for every criterion, and
  the pass claim of criterion 23, depend on the owner running
  `node apps/desktop/verify-owner-proof.mjs` (or the equivalent registered commands) and
  the host judging the actual output.
- The walkthrough tests require built workspace packages (`packages/*/dist`) and a
  working Git installation; the runner's first step (`npm run build:packages`) covers
  the package build. This was verified structurally, not by execution.
- The task instruction refers to a "template"; no separate template file exists in the
  committed tree. The template was interpreted as the runner's embedded per-criterion
  test-name template strings in `apps/desktop/verify-owner-proof.mjs`, which are
  character-identical to the committed walkthrough test names. Flagged here rather than
  silently resolved against a different artifact.