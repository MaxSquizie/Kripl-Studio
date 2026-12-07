# Committed behavior fact sheet: FactoryCoordinator planning operations

Scope: the committed source of `packages/factory-runtime/src/factory-coordinator.ts`, with the supporting
definitions it imports from `src/store.ts`, `src/graph.ts`, `src/journal.ts`, `src/git-workspace.ts` and
`src/gate.ts`. Every claim below quotes the committed lines it describes. Revision:
`11774f47a58d7dbbb232b70280ac95bc4fd6d77f`.

## 1. Module import/export names

`packages/factory-runtime/src/factory-coordinator.ts` begins with these imports (committed lines):

```ts
import { randomUUID } from "node:crypto";

import { StaleSequenceError } from "./store.ts";
import type { FactorySqliteStore } from "./store.ts";
import type { AttemptWorkspace, GitWorkspaceHost, SealedCandidate } from "./git-workspace.ts";
import type { GateRunner } from "./gate.ts";
import type { EvidenceRecord, RoleName } from "./types.ts";
import type { FabricRunConfig, TaskNode, TaskState, TaskStatus } from "./types.ts";
import type { FactoryEvent, FabricState } from "./journal.ts";
import { DomainValidationError, validateDependencyGraph, validateTaskNode } from "./graph.ts";
import { deriveAcceptancePhase, nextIntegrationStep, parseJudgeReview } from "./coordinator.ts";
import type { AcceptancePhase, IntegrationStep, JudgeReviewInput } from "./coordinator.ts";
```

Value exports of `factory-coordinator.ts` (declared with `export`):

- `export class FactoryCoordinatorError extends Error` (with `export class FactoryCoordinator {`).
- `export function parsePlanSubmission(input: unknown): TaskNode[]`.
- Type-only exports: `AgentTurnUsage`, `AgentTurnRequest`, `AgentTurnResult`, `AgentTurnHost`,
  `ExecutionControlRequest`, `BoundaryDecision`, `ExecutionSnapshot`, `TaskStepResult`,
  `TaskIntegrationResult`, `OwnerAcceptanceRecord`, `ContinuousStopReason`, `ContinuousRunResult`,
  `PlanningMode`, `PlanningInitiation`, `OwnerPlanSubmission`, `PlanRevisionAcceptance`.

Error classes involved and the files where each is defined (committed):

- `FactoryCoordinatorError` — defined in `src/factory-coordinator.ts`:

  ```ts
  export class FactoryCoordinatorError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "FactoryCoordinatorError";
    }
  }
  ```

- `DomainValidationError` — defined in `src/graph.ts`:

  ```ts
  export class DomainValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "DomainValidationError";
    }
  }
  ```

- `StaleSequenceError` — defined in `src/store.ts` as a subclass of `FactoryStoreError` (also in
  `src/store.ts`), and carries `currentSequence`:

  ```ts
  export class StaleSequenceError extends FactoryStoreError {
    readonly currentSequence: number;

    constructor(currentSequence: number) {
      super(`stale journal sequence: current sequence is ${currentSequence}`);
      this.name = "StaleSequenceError";
      this.currentSequence = currentSequence;
    }
  }
  ```

- `FactoryJournalError` — defined in `src/journal.ts` as a subclass of `DomainValidationError`:

  ```ts
  export class FactoryJournalError extends DomainValidationError {
    constructor(message: string) {
      super(message);
      this.name = "FactoryJournalError";
    }
  }
  ```

- `GitWorkspaceError` / `GitVersionError` — defined in `src/git-workspace.ts`; `GateError` — defined in
  `src/gate.ts`. None of the three planning operations calls into the workspace host or the gate runner
  (no `this.workspace.*` or `this.gate.*` statement occurs inside `initiatePlanning`, `submitOwnerPlan` or
  `acceptOwnerPlanRevision`), so these error classes cannot originate from those three operations in the
  committed code.

## 2. Constructor

Committed signature and guards:

```ts
export class FactoryCoordinator {
  private readonly store: FactorySqliteStore;
  private readonly workspace: GitWorkspaceHost;
  private readonly gate: GateRunner;
  private readonly agentHost: AgentTurnHost;
  ...
  constructor(store: FactorySqliteStore, workspace: GitWorkspaceHost, gate: GateRunner, agentHost: AgentTurnHost) {
    if (!store) {
      throw new FactoryCoordinatorError("the coordinator requires the durable store");
    }
    if (!workspace) {
      throw new FactoryCoordinatorError("the coordinator requires the Git workspace host");
    }
    if (!gate) {
      throw new FactoryCoordinatorError("the coordinator requires the approved gate runner");
    }
    if (!agentHost || typeof agentHost.runTurn !== "function" || typeof agentHost.dispose !== "function") {
      throw new FactoryCoordinatorError("the coordinator requires a generic agent-turn host");
    }
    ...
    this.parsePlan = parsePlanSubmission;
    ...
  }
```

Every constructor failure point throws `FactoryCoordinatorError` (defined in `src/factory-coordinator.ts`).
The constructor assigns `this.parsePlan = parsePlanSubmission`, so `submitOwnerPlan` parses with the module-level
`parsePlanSubmission` (which throws `DomainValidationError`).

## 3. `initiatePlanning`

Committed signature and body:

```ts
initiatePlanning(executionId: string, runId: string, mode: PlanningMode, expectedSequence: number): PlanningInitiation {
  if (!PLANNING_MODES.has(mode)) {
    throw new FactoryCoordinatorError(`unknown planning mode "${String(mode)}"`);
  }
  this.matchExecution(executionId);
  requireNonEmptyString(runId, "run id");
  const state = this.store.state(runId);
  if (state.config !== null) {
    throw new FactoryCoordinatorError(`planning is already initiated for run "${runId}"`);
  }
  if (Object.keys(state.tasks).length > 0 || state.replanProposal !== null) {
    throw new FactoryCoordinatorError(`run "${runId}" is not a fresh planning slate`);
  }
  const binding = this.store.getRunBinding(runId);
  const entry = this.store.listRuns().find((candidate) => candidate.id === runId);
  if (entry === undefined) {
    throw new FactoryCoordinatorError(`unknown run "${runId}"`);
  }
  const config: FabricRunConfig = {
    id: runId,
    name: entry.name,
    objective: entry.objective,
    totalTokenBudget: entry.totalTokenBudget,
    maxSteps: entry.maxSteps
  };
  const sequence = this.appendJournal(
    runId,
    [{ kind: "run_created", config, roles: binding.roles, checks: binding.checks }],
    expectedSequence
  );
  this.store.markRunCreated(runId);
  return { runId, executionId, mode, sequence };
}
```

Arguments: `executionId: string`, `runId: string`, `mode: PlanningMode` where

```ts
export type PlanningMode = "autonomous" | "plan-first" | "strict-plan";

const PLANNING_MODES = new Set<string>(["autonomous", "plan-first", "strict-plan"]);
```

and `expectedSequence: number`. Return shape:

```ts
export interface PlanningInitiation {
  runId: string;
  executionId: string;
  mode: PlanningMode;
  sequence: number;
}
```

Failure points, in committed guard order, with the exact class thrown:

1. Unknown mode → `FactoryCoordinatorError` (`unknown planning mode "..."`).
2. `this.matchExecution(executionId)` → `FactoryCoordinatorError` from one of:
   - `requireNonEmptyString(executionId, "execution id")` → `FactoryCoordinatorError("execution id must be a non-empty string")`;
   - no active execution → `FactoryCoordinatorError("no execution is active for this coordinator")`;
   - id mismatch → `FactoryCoordinatorError(\`execution "${executionId}" does not match the active execution "..."\`)`.
   Committed `matchExecution`:

   ```ts
   private matchExecution(executionId: string): ExecutionSnapshot {
     requireNonEmptyString(executionId, "execution id");
     const execution = this.activeExecution;
     if (execution === null) {
       throw new FactoryCoordinatorError("no execution is active for this coordinator");
     }
     if (execution.executionId !== executionId) {
       throw new FactoryCoordinatorError(
         `execution "${executionId}" does not match the active execution "${execution.executionId}"`
       );
     }
     return { ...execution };
   }
   ```

3. Empty `runId` → `FactoryCoordinatorError` via
   `requireNonEmptyString(value, label)`:

   ```ts
   function requireNonEmptyString(value: unknown, label: string): string {
     if (typeof value !== "string" || value.trim().length === 0) {
       throw new FactoryCoordinatorError(`${label} must be a non-empty string`);
     }
     return value;
   }
   ```

4. Unknown run id → note the committed order: `this.store.state(runId)` runs **before** the coordinator's own
   `unknown run` guard, and `store.state` calls the store's `requireRun`:

   ```ts
   private requireRun(runId: string): void {
     const row = this.stmt(`SELECT run_id FROM runs WHERE run_id = ?`).get(runId) as Row | undefined;
     if (row === undefined) {
       throw new FactoryStoreError(`unknown run "${runId}"`);
     }
   }
   ```

   So for an unknown run id, `initiatePlanning` throws **`FactoryStoreError`** (defined in `src/store.ts`),
   message `unknown run "..."`. The later `entry === undefined` check that would throw
   `FactoryCoordinatorError` (`unknown run "..."`) is only reachable if a run row exists but is absent from
   `listRuns()` (the store lists at most `MAX_LIST_LIMIT = 500` runs, ordered by `created_at DESC, run_id ASC`).

5. `state.config !== null` → `FactoryCoordinatorError` (`planning is already initiated for run "..."`).
6. Non-slate (tasks exist or a replan proposal is pending) → `FactoryCoordinatorError`
   (`run "..." is not a fresh planning slate`). Guard: `Object.keys(state.tasks).length > 0 || state.replanProposal !== null`.
7. Sequence problems from `this.appendJournal(...)` — see section 6 for exact semantics:
   - non-integer/negative `expectedSequence` → `FactoryCoordinatorError("expectedSequence must be a non-negative integer")`;
   - stale `expectedSequence` → `StaleSequenceError` (defined in `src/store.ts`) carrying `currentSequence`;
   - journal `run_created` validation failure → `FactoryStoreError` (the store wraps journal errors:
     `throw new FactoryStoreError(error instanceof Error ? error.message : String(error))` inside
     `appendWithinTransaction`; the underlying journal error is `FactoryJournalError`, e.g.
     `"run is already created"`, thrown by `applyRunCreated`).
   - Empty event array or non-integer `expectedSequence` at the store boundary → `FactoryStoreError`
     (`"append requires at least one event"` / `"expectedSequence must be a non-negative integer"`); the
     coordinator's own integer check fires first.

Successful calls also invoke `this.store.markRunCreated(runId)`, which commits
`UPDATE runs SET draft = 0 WHERE run_id = ?` in its own transaction.

## 4. `submitOwnerPlan`

Committed signature and body:

```ts
submitOwnerPlan(executionId: string, runId: string, plan: unknown, expectedSequence: number): OwnerPlanSubmission {
  this.matchExecution(executionId);
  requireNonEmptyString(runId, "run id");
  const state = this.store.state(runId);
  if (state.config === null) {
    throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
  }
  if (Object.keys(state.tasks).length > 0) {
    throw new FactoryCoordinatorError(`run "${runId}" already carries a plan and accepts the owner plan only once`);
  }
  if (state.replanProposal !== null) {
    throw new FactoryCoordinatorError(`run "${runId}" has a pending plan revision proposal`);
  }
  const tasks = this.parsePlan(plan);
  const knownCheckIds = new Set(state.checks.map((check) => check.id));
  for (const task of tasks) {
    validateTaskNode(task, knownCheckIds);
  }
  validateDependencyGraph(tasks);
  const sequence = this.appendJournal(runId, [{ kind: "tasks_added", tasks }], expectedSequence);
  return { runId, executionId, taskIds: tasks.map((task) => task.id), sequence };
}
```

Arguments: `executionId: string`, `runId: string`, `plan: unknown`, `expectedSequence: number`. Return shape:

```ts
export interface OwnerPlanSubmission {
  runId: string;
  executionId: string;
  taskIds: string[];
  sequence: number;
}
```

Exact committed guard order and thrown classes:

1. `this.matchExecution(executionId)` → `FactoryCoordinatorError` (same three sub-cases as section 3.2).
2. `requireNonEmptyString(runId, "run id")` → `FactoryCoordinatorError("run id must be a non-empty string")`.
3. `this.store.state(runId)` → `FactoryStoreError` for an unknown run (`unknown run "..."`), because the store's
   `requireRun` runs before any coordinator guard could catch it.
4. `state.config === null` → `FactoryCoordinatorError` (`run "..." has no created planning configuration`).
5. **Duplicate-plan guard**: `if (Object.keys(state.tasks).length > 0)` →
   `FactoryCoordinatorError` with message `run "${runId}" already carries a plan and accepts the owner plan only once`.
   - Preceded by: guards 1–4 (execution match, non-empty run id, run existence via the store, created
     configuration).
   - Followed by: the pending-proposal guard (`state.replanProposal !== null`), so a run with **both** tasks and
     a pending proposal hits the duplicate-plan guard first and throws the `already carries a plan` error.
6. `state.replanProposal !== null` → `FactoryCoordinatorError` (`run "..." has a pending plan revision proposal`).
7. `this.parsePlan(plan)` → `DomainValidationError` (defined in `src/graph.ts`), raised by
   `parsePlanSubmission` for any shape violation (section 5). Note the class split: plan-shape violations are
   `DomainValidationError`, while all run/execution state guards are `FactoryCoordinatorError`.
8. Per-task `validateTaskNode(task, knownCheckIds)` (from `src/graph.ts`) → `DomainValidationError`, e.g.
   `invalid task id`, `requires a non-empty write scope`, `references unknown check id "..."`,
   `maxAttempts must be between 1 and ${MAX_TASK_ATTEMPTS}` (`MAX_TASK_ATTEMPTS = 10`, committed in `src/graph.ts`).
9. `validateDependencyGraph(tasks)` (from `src/graph.ts`) → `DomainValidationError`, e.g.
   `duplicate task id "..."`, `depends on unknown task "..."`, `task dependency cycle detected at "..."`.
10. `this.appendJournal(runId, [{ kind: "tasks_added", tasks }], expectedSequence)` → same sequence semantics as
    section 6. Additionally, the store re-validates inside the journal: `applyTasksAdded` wraps its validation
    failures as `FactoryJournalError`, and `appendWithinTransaction` wraps those as `FactoryStoreError`
    (`throw new FactoryStoreError(error instanceof Error ? error.message : String(error))`). Because the
    coordinator pre-validates in steps 7–9, a coordinator-level shape failure surfaces as `DomainValidationError`
    before the store can wrap anything.

## 5. Strict-JSON plan shape (`parsePlanSubmission`) and the "in-process Director path"

**Flagged finding:** the committed `initiatePlanning` contains no agent call; its body (quoted in section 3)
only appends a `run_created` event and calls `markRunCreated`. There is therefore **no in-process Director
generation path** in the committed `FactoryCoordinator` — the mode argument (`"autonomous" | "plan-first" |
"strict-plan"`) is recorded in the returned `PlanningInitiation` but does not drive any inference inside these
three operations. The strict-JSON Director plan contract exists as the exported parser
`parsePlanSubmission`, which the coordinator binds in its constructor
(`this.parsePlan = parsePlanSubmission;`) and applies to owner submissions in `submitOwnerPlan`.

The committed parser:

```ts
export function parsePlanSubmission(input: unknown): TaskNode[] {
  if (!isRecord(input)) {
    throw new DomainValidationError("plan submission must be a JSON object");
  }
  for (const key of Object.keys(input)) {
    if (!PLAN_INPUT_KEYS.has(key)) {
      throw new DomainValidationError(`plan submission must not contain the field "${key}"`);
    }
  }
  if (input["role"] !== "director") {
    throw new DomainValidationError("plan submission role must be pinned to \"director\"");
  }
  const tasks = input["tasks"];
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > MAX_PLAN_TASKS) {
    throw new DomainValidationError(`plan submission tasks must be a non-empty array of at most ${MAX_PLAN_TASKS} tasks`);
  }
  return tasks.map((task, index) => parsePlanTask(task, index));
}
```

Expected shape and committed bounds:

- Top level: a JSON object with exactly the keys from `const PLAN_INPUT_KEYS = new Set(["role", "tasks"]);`.
- `role` must be the literal `"director"`.
- `tasks`: array, `1..MAX_PLAN_TASKS` entries (`const MAX_PLAN_TASKS = 256;`).
- Each task: an object whose keys are exactly `PLAN_TASK_KEYS`
  (`const PLAN_TASK_KEYS = new Set(["id", "title", "instruction", "writeScope", "dependsOn", "checkIds", "maxAttempts"]);`),
  with no extra and no missing field. Committed per-field parsing in `parsePlanTask`:

  ```ts
  const task: TaskNode = {
    id: requirePlanText(value["id"], `plan task at index ${index} id`),
    title: requirePlanText(value["title"], `plan task at index ${index} title`),
    instruction: requirePlanText(value["instruction"], `plan task at index ${index} instruction`),
    writeScope: requirePlanStringList(value["writeScope"], `plan task at index ${index} writeScope`),
    dependsOn: requirePlanStringList(value["dependsOn"], `plan task at index ${index} dependsOn`),
    checkIds: requirePlanStringList(value["checkIds"], `plan task at index ${index} checkIds`),
    maxAttempts: requirePlanPositiveInteger(value["maxAttempts"], `plan task at index ${index} maxAttempts`)
  };
  ```

  - `requirePlanText`: non-empty trimmed string, at most `MAX_PLAN_TEXT_LENGTH = 65_536` characters;
    otherwise `DomainValidationError("${label} must be a non-empty bounded string")`.
  - `requirePlanStringList`: array of non-empty strings, at most `MAX_PLAN_LIST_ENTRIES = 256` entries and each
    at most `MAX_PLAN_TEXT_LENGTH`; otherwise `DomainValidationError("${label} must be a bounded array of non-empty strings")`.
  - `requirePlanPositiveInteger`: integer `> 0`; otherwise
    `DomainValidationError("${label} must be a positive integer")`.
  - All these helpers throw `DomainValidationError` defined in `src/graph.ts`.

All `parsePlanSubmission` failures throw `DomainValidationError`; none throw `FactoryCoordinatorError`.

## 6. Sequence and `currentSequence` semantics

Committed private helpers:

```ts
private assertSequence(runId: string, expectedSequence: number): number {
  requireNonEmptyString(runId, "run id");
  if (!Number.isInteger(expectedSequence) || expectedSequence < 0) {
    throw new FactoryCoordinatorError("expectedSequence must be a non-negative integer");
  }
  const current = this.store.sequence(runId);
  if (current !== expectedSequence) {
    throw new StaleSequenceError(current);
  }
  return current;
}

private appendJournal(runId: string, events: readonly FactoryEvent[], expectedSequence: number): number {
  this.assertSequence(runId, expectedSequence);
  return this.store.append(runId, events, expectedSequence);
}
```

Store side (`src/store.ts`), committed:

```ts
private runSequence(runId: string): number {
  const row = this.stmt(
    `SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events WHERE run_id = ?`
  ).get(runId) as Row | undefined;
  return row === undefined ? 0 : asNumber(row["sequence"]);
}
```

and the insert path:

```ts
`CREATE TABLE events (
   sequence INTEGER PRIMARY KEY AUTOINCREMENT,
   run_id TEXT NOT NULL REFERENCES runs(run_id),
   event_json TEXT NOT NULL
 )`,
```

```ts
private appendWithinTransaction(runId: string, events: readonly FactoryEvent[], expectedSequence: number): number {
  this.requireRun(runId);
  const current = this.runSequence(runId);
  if (current !== expectedSequence) {
    throw new StaleSequenceError(current);
  }
  ...
  for (const event of events) {
    insert.run(runId, JSON.stringify(event));
  }
  return this.runSequence(runId);
}
```

Consequences, all directly from the quoted code:

- `events.sequence` is a **global** `AUTOINCREMENT` primary key shared by all runs; a run's `sequence` is
  `MAX(sequence)` over its own events, so per-run sequence numbers are sparse across runs and increase by the
  number of rows inserted for that run (one per event).
- A fresh run with no events has `sequence(runId) === 0` (`COALESCE(MAX(sequence), 0)`).
- After a successful `initiatePlanning`, the returned `sequence` equals the value returned by
  `appendJournal` → `store.append` → `runSequence(runId)`, i.e. the global `AUTOINCREMENT` id of the single
  inserted `run_created` row (not `1` in general, and not a per-run count). `store.sequence(runId)` afterwards
  equals the returned `sequence`, and the next call must pass that value as `expectedSequence` or receive
  `StaleSequenceError`.
- After a successful `submitOwnerPlan`, the returned `sequence` equals the post-insert `MAX(sequence)` for the run;
  one `tasks_added` row is inserted, so the value advances by exactly the global row id consumed by that insert.
- After a successful `acceptOwnerPlanRevision`, the same holds for the single `replan_accepted` row.
- `currentSequence` exists only on `StaleSequenceError` (`readonly currentSequence: number` in `src/store.ts`);
  it is the run's current `MAX(sequence)` observed at the mismatch point. It appears on failure, not on success.
- The stale check runs twice per successful call: once in the coordinator's `assertSequence` (throwing
  `StaleSequenceError` before any insert) and once inside the store transaction's `appendWithinTransaction`
  (throwing the same class from `src/store.ts`). A non-integer/negative `expectedSequence` fails first in the
  coordinator with `FactoryCoordinatorError("expectedSequence must be a non-negative integer")`.

## 7. `acceptOwnerPlanRevision`

Committed signature and body:

```ts
acceptOwnerPlanRevision(executionId: string, runId: string, expectedSequence: number): PlanRevisionAcceptance {
  this.matchExecution(executionId);
  requireNonEmptyString(runId, "run id");
  const state = this.store.state(runId);
  if (state.config === null) {
    throw new FactoryCoordinatorError(`run "${runId}" has no created planning configuration`);
  }
  const proposal = state.replanProposal;
  if (proposal === null) {
    throw new FactoryCoordinatorError(`no plan revision is pending for run "${runId}"`);
  }
  const sequence = this.appendJournal(runId, [{ kind: "replan_accepted" }], expectedSequence);
  return { runId, executionId, acceptedTaskIds: proposal.map((task) => task.id), sequence };
}
```

Arguments: `executionId: string`, `runId: string`, `expectedSequence: number`. Return shape:

```ts
export interface PlanRevisionAcceptance {
  runId: string;
  executionId: string;
  acceptedTaskIds: string[];
  sequence: number;
}
```

Failure points in committed order:

1. `this.matchExecution(executionId)` → `FactoryCoordinatorError` (section 3.2 sub-cases).
2. `requireNonEmptyString(runId, "run id")` → `FactoryCoordinatorError`.
3. `this.store.state(runId)` → `FactoryStoreError` (`unknown run "..."`) for an unknown run id.
4. `state.config === null` → `FactoryCoordinatorError` (`run "..." has no created planning configuration`).
5. `proposal === null` → `FactoryCoordinatorError` (`no plan revision is pending for run "..."`).
6. `this.appendJournal(runId, [{ kind: "replan_accepted" }], expectedSequence)` → sequence semantics of
   section 6. Journal-side, `applyReplanAccepted` (in `src/journal.ts`) re-checks and re-validates the pending
   proposal:

   ```ts
   function applyReplanAccepted(state: FabricState): void {
     const proposal = state.replanProposal;
     if (proposal === null) {
       throw new FactoryJournalError("no replan proposal is pending");
     }
     validateReplanTasks(state, { kind: "replan_proposed", tasks: proposal }, false);
     ...
   ```

   Any such `FactoryJournalError` (a `DomainValidationError` subclass, defined in `src/journal.ts`) is wrapped by
   `appendWithinTransaction` as `FactoryStoreError` before leaving `store.append`. The returned
   `acceptedTaskIds` are the ids of the proposal captured **before** the append
   (`proposal.map((task) => task.id)`); on success the journal applies the proposal (replacing never-started queued
   task contracts and inserting new queued tasks) and clears `state.replanProposal`.

## 8. Shared preconditions of all three operations

All three begin by requiring an active execution. Committed:

```ts
startExecution(executionId?: string | undefined): ExecutionSnapshot {
  if (this.activeExecution !== null) {
    throw new FactoryCoordinatorError(
      `execution "${this.activeExecution.executionId}" is still active; only a single execution may run at a time`
    );
  }
  const resolved = executionId === undefined ? randomUUID() : requireNonEmptyString(executionId, "execution id");
  const snapshot: ExecutionSnapshot = { executionId: resolved, control: "run" };
  this.activeExecution = snapshot;
  this.pendingControl = null;
  return { ...snapshot };
}
```

and control matching via `matchExecution` (section 3.2). `endExecution`, `requestControl`,
`applyPendingControl`/`observeBoundary` and the pause/stop control strings are as committed in
`factory-coordinator.ts`; none of the three planning operations consults `pendingControl` or calls
`observeBoundary` in the committed source.
