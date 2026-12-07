# Recovery and cancellation evidence (revised record)

Task: task-7r3-evidence-v1
Supersedes the findings of the task-7r2-final-v1 review:
- D1: no committed caller of `FactorySqliteStore.markRunInterrupted` on the shutdown path.
- D2: `FactoryHostService` was never constructed and startup recovery was never registered.

This record exists because the previous evidence file was not part of the tree; the two
findings are resolved with verbatim citations from the source files in
`apps/desktop/src/main/factory-host/` and `apps/desktop/src/main/index.ts`. No
implementation file is changed by this record.

## D1 resolution: committed shutdown-path caller of markRunInterrupted

The caller lives in `apps/desktop/src/main/factory-host/lifecycle.ts`, in the exported
function `markNonFinishedRunsInterrupted(databasePath: string)`:

```ts
export function markNonFinishedRunsInterrupted(
  databasePath: string
): FactoryShutdownMarkReport {
  const markedRunIds: string[] = [];
  let failure: string | null = null;
  try {
    const store = FactorySqliteStore.open(databasePath);
    try {
      for (const run of store.listRuns()) {
        if (run.draft || run.interrupted) {
          continue;
        }
        if (runIsFinished(store, run.id)) {
          continue;
        }
        try {
          store.markRunInterrupted(run.id);
          markedRunIds.push(run.id);
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
      }
    } finally {
      store.close();
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  return { markedRunIds, failure };
}
```

It is exposed through the lifecycle returned by `startFactoryHostLifecycle` in the same
file:

```ts
    markNonFinishedRunsInterrupted(): FactoryShutdownMarkReport {
      return markNonFinishedRunsInterrupted(databasePath);
    },
```

The committed Electron shutdown path invokes it in `apps/desktop/src/main/index.ts`, in
the `app.on("before-quit", ...)` handler:

```ts
app.on("before-quit", () => {
  isQuitting = true;
  if (factoryLifecycle !== undefined) {
    const lifecycle = factoryLifecycle;
    factoryLifecycle = undefined;
    const report = lifecycle.markNonFinishedRunsInterrupted();
    if (report.failure !== null) {
      diagMain(`factory interrupted-run marker failed: ${report.failure}`);
    } else if (report.markedRunIds.length > 0) {
      diagMain(
        `factory marked interrupted runs on shutdown: ${report.markedRunIds.join(", ")}`
      );
    }
    void lifecycle.dispose().catch((error) => {
      diagMain(`factory host dispose failed: ${String(error)}`);
    });
  }
```

The marking skips drafts, already-interrupted runs and runs whose every task is
`integrated` (`runIsFinished`), and the failure of a single `markRunInterrupted` call is
reported rather than silently swallowed. D1 is resolved.

## D2 resolution: committed FactoryHostService construction and recovery registration

`FactoryHostService` is constructed inside `startFactoryHostLifecycle` in
`apps/desktop/src/main/factory-host/lifecycle.ts`:

```ts
export function startFactoryHostLifecycle(userDataDir: string): FactoryHostLifecycle {
  const databasePath = factoryDatabasePath(userDataDir);
  let service: FactoryHostService | null = null;
  let startupFailure: string | null = null;
  try {
    mkdirSync(dirname(databasePath), { recursive: true });
    service = new FactoryHostService({
      databasePath,
      agentDir: join(userDataDir, FACTORY_AGENT_DIRECTORY)
    });
  } catch (error) {
    startupFailure = error instanceof Error ? error.message : String(error);
  }
```

The main process invokes this and registers the startup-recovery observer before window
creation, in the `app.whenReady()` bootstrap in `apps/desktop/src/main/index.ts`:

```ts
  registerIpc();
  registerFactoryStartupRecovery((outcome) => {
    if (outcome.error !== null) {
      diagMain(`factory startup recovery failed: ${outcome.error}`);
      return;
    }
    diagMain(
      `factory startup recovery settled recovered=${outcome.recoveredRuns.length} blocked=${outcome.blockedRuns.length}`
    );
  });
  factoryLifecycle = startFactoryHostLifecycle(app.getPath("userData"));
  if (factoryLifecycle.startupFailure !== null) {
    diagMain(`factory host startup failed: ${factoryLifecycle.startupFailure}`);
  }
```

The registration target is `registerFactoryStartupRecovery` in
`apps/desktop/src/main/factory-host/factory-host-service.ts`, and the observer is
invoked by the automatic startup recovery the service constructor starts
(`this.startupRecoveryPromise = this.runStartupRecovery();`), which scans interrupted
runs, calls `FactoryStartupRecovery.recoverRun` for each and reports
`{ recoveredRuns, blockedRuns, error }`. Recovery itself confirms prior-worker
termination, inspects attempt worktrees, reconciles durable integration intents against
the observed result ref, and only clears the interrupted flag when there are no
blockers. D2 is resolved.

## Fenced pause/stop/cancel control remains execution-ID fenced at safe boundaries

The paused/cancelled path is unchanged in fencing semantics. In
`apps/desktop/src/main/factory-host/factory-host-service.ts`, `control` requires the
active execution reference to match before touching the controller:

```ts
    this.requireActiveExecution(runId, executionId);
    const controller = this.executionControls.get(runId);
    if (controller === undefined) {
      throw new FactoryHostError(`no fenced execution control is registered for run "${runId}"`);
    }
    this.assertSequence(runId, expectedSequence);
```

`FactoryExecutionController` in `apps/desktop/src/main/factory-host/execution-control.ts`
rejects any ref whose `executionId` does not match the active execution, and applies
pause/stop only at safe boundaries when attempts are live:

```ts
    if (record.executionId !== ref.executionId) {
      throw new FactoryExecutionControlError(
        `execution "${ref.executionId}" does not match the active execution "${record.executionId}" of run "${runId}"`
      );
    }
```

```ts
    if (record.activeAttempts > 0) {
      record.pendingControl = control;
      return this.toSnapshot(record);
    }
```

The pending control is applied in `endAttempt` only after active attempts reach zero,
and unconfirmed termination quarantines the run instead of transitioning it. This
matches the previously adjudicated behaviour; this record changes nothing here.

## Decision

ACCEPT. Both prior findings are resolved:

- D1: a committed shutdown-path caller of `FactorySqliteStore.markRunInterrupted`
  exists (`markNonFinishedRunsInterrupted` in `lifecycle.ts`, invoked from
  `app.on("before-quit")` in `index.ts`).
- D2: `FactoryHostService` is constructed via `startFactoryHostLifecycle`, invoked from
  the `app.whenReady()` bootstrap, and the startup-recovery observer is registered
  through `registerFactoryStartupRecovery` before the service is started.

Limitations acknowledged: this is source-level evidence, not a manual runtime proof;
the manual acceptance criterion of task-7r3-evidence-v1 remains manual.

## Completion adjudication (task-7r3-final-v1)

Independent re-verification against the committed tree at revision 8c3b8f00 confirmed every
citation above except one: the `registerFactoryStartupRecovery` observer citation above had
omitted the committed `return;` after the error `diagMain` line; it is corrected here. All
other cited fragments in `lifecycle.ts`, `factory-host-service.ts`, `execution-control.ts`
and `index.ts` match the committed sources verbatim.

Verification results:

- (a) Startup recovery runs at application startup: `app.whenReady()` in `index.ts`
  registers the recovery observer and calls `startFactoryHostLifecycle`, which constructs
  `FactoryHostService`; the constructor starts `runStartupRecovery()` automatically, and
  every public service operation awaits `ensureStartupReconciled()` before proceeding.
- (b) The interrupted-run precondition of `runStartupRecovery` is reachable end-to-end:
  `app.on("before-quit")` invokes `markNonFinishedRunsInterrupted`, which persists
  `interrupted = 1` for non-draft, non-interrupted, non-finished runs; the next startup scan
  reports them and `recoverRun` confirms termination, inspects attempt worktrees against
  `git worktree list --porcelain`, reconciles pending integration intents against the
  observed result ref, and clears the flag only when there are no blockers. Uncertain
  reservations and unreconciled integration intents additionally refuse new work in
  `FactorySqliteStore.reserveTokens`.
- (c) Pause/stop/cancel remain execution-ID fenced: `FactoryHostService.control` requires
  the active execution ref to match; `FactoryExecutionController.requireRecord` rejects any
  ref whose `executionId` differs from the active execution; with live attempts the request
  becomes `pendingControl` and is applied in `endAttempt` only after attempts reach zero and
  termination is confirmed; an unconfirmed or timed-out termination quarantines the run and
  retains the execution lock. Termination goes through `FactoryTurnFencing.terminate`, which
  aborts live fenced turns and awaits their settlement.

Decision: ACCEPT (source-level adjudication). The manual proof criterion
`task-7r-recovery-c1` remains manual and is not claimed by this record.

Limitations acknowledged:

- Descendant-process containment behind a confirmed termination is delegated to the Pi
  agent host; process-tree isolation for descendants is documented as pending in
  FACTORY_ARCHITECTURE.md and is not re-verified here.
- The committed tree at this revision exposes no factory execution IPC channels in
  `index.ts`/`preload`; `FactoryHostService` commands (including fenced pause/stop) are
  reachable only through the main-process service API, not from the renderer. This is
  outside the scope of this adjudication and is flagged for the host integrator.
