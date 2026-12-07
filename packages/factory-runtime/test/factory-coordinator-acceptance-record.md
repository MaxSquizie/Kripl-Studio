# Factory coordinator planning test — acceptance adjudication record

Task: task-8s-final-v1 (adjudication of the committed coordinator planning test
against the fact sheet, retaining the original manual criterion `task-8r1-c1`).

Method: static inspection only. This record was produced by reading the
committed tree in this session. No shell, git or test tool is available in
this session, no command was executed, and this record claims no executed
results. The manual proof criterion `task-8r1-c1` remains manual; the owner
executes the suite and performs manual acceptance.

## Criterion task-8r1-c1 — per-clause finding

### Clause: imports resolve to `src` via explicit `.ts` specifiers

Verified. `packages/factory-runtime/test/factory-coordinator.test.mjs`
imports, verbatim:

```javascript
import { FactoryCoordinator, FactoryCoordinatorError } from "../src/factory-coordinator.ts";
import { DomainValidationError } from "../src/graph.ts";
import { FactorySqliteStore, FactoryStoreError, StaleSequenceError } from "../src/store.ts";
import { GitWorkspaceHost } from "../src/git-workspace.ts";
import { GateRunner } from "../src/gate.ts";
```

Every imported binding was confirmed to be a real export of the corresponding
committed module:

- `FactoryCoordinator`, `FactoryCoordinatorError` — `src/factory-coordinator.ts`
  (`export class FactoryCoordinatorError extends Error`, `export class FactoryCoordinator`).
- `DomainValidationError` — `src/graph.ts`.
- `FactorySqliteStore`, `FactoryStoreError`, `StaleSequenceError` — `src/store.ts`
  (`StaleSequenceError extends FactoryStoreError` with `readonly currentSequence`).
- `GitWorkspaceHost` — `src/git-workspace.ts` (static `create(request: PrivateCloneRequest)`;
  the fixture passes exactly `sourcePath`, `privateRoot`, `resultRef`).
- `GateRunner` — `src/gate.ts` (static `create(options: GateRunnerOptions)`;
  the fixture passes `repositoryPath: workspace.repositoryPath` and `inspectionRoot`;
  `repositoryPath` is a real readonly field of `GitWorkspaceHost`).

Other imports are Node built-ins only (`node:assert/strict`, `node:test`,
`node:child_process`, `node:crypto`, `node:fs/promises`, `node:os`, `node:path`,
`node:util`). No package-external or missing specifier appears.

### Clause: no unbound identifiers

Verified by full-file read. Every identifier used is either imported or
declared in the file: `assert`, `test`, `execFileAsync`, `RESULT_REF`,
`BASE_ROLES`, `UNIT_TESTS`, `taskNode`, `directorPlan`, `directorPlanResponse`,
`ScriptedAgentHost`, `git`, `createSourceRepository`, `createFixture`,
`disposeFixture`, `seedRunDraft`, plus the imported bindings and the Node
globals `process`, `Error`, `JSON`, `Number`, `Promise`. No helper is
referenced that the file does not define; all file-local helpers are used.

### Clause: real temporary Git repository and FactorySqliteStore over a temporary file with cleanup

Verified. `createSourceRepository` runs real `git init --initial-branch=main`,
`git config`, `git add`, `git commit`, `git rev-parse HEAD` through
`execFileAsync` in a `mkdtemp` directory under `os.tmpdir()`.
`createFixture` then runs `GitWorkspaceHost.create` (which enforces the
committed Git 2.38 minimum and clones the committed source into a private
repository) and constructs `new FactorySqliteStore(join(root, "factory.db"))`
— a real database file in the same temporary root. `disposeFixture` calls
`fixture.store.close()` and `rm(fixture.root, { recursive: true, force: true })`
in a `finally` block of every test.

### Clause: deterministic in-memory agent-turn host

Verified. `ScriptedAgentHost` implements both members of the committed
`AgentTurnHost` interface (`runTurn(request)` returning
`{ role, turnSessionId: null, response, usage: null }` and `dispose()`),
consumes a fixed response script, records calls and throws on disposal or an
empty script. It satisfies the constructor guard
`typeof agentHost.runTurn === "function" && typeof agentHost.dispose === "function"`.
Per the fact sheet section 5 ("Flagged finding"), none of the three planning
operations calls the agent host; the test asserts `agentHost.calls.length === 0`
after `initiatePlanning`, consistent with that finding.

### Clause: named tests written against the committed module signatures

Verified. The file declares exactly three tests, named
`initiatePlanning`, `submitOwnerPlan` and `acceptOwnerPlanRevision`. Each is
traced to a documented behavior section of
`packages/factory-runtime/test/factory-coordinator-behavior.md` below, and
each call site matches the committed signatures
(`initiatePlanning(executionId, runId, mode, expectedSequence)`,
`submitOwnerPlan(executionId, runId, plan, expectedSequence)`,
`acceptOwnerPlanRevision(executionId, runId, expectedSequence)`,
`startExecution(executionId?)`, four-argument constructor order
`store, workspace, gate, agentHost`).

### Clause: no source or pre-existing test file is modified

Partially verifiable in this session, recorded as a limitation. This session
has no git access and no shell, so a commit-diff verification of "sole added
file" and "nothing else modified" cannot be produced here; the host's
acceptance performs the diff check. What inspection establishes:

- The test file is fully self-contained: it imports only Node built-ins and
  the five committed `src` modules listed above, defines every fixture inline,
  and writes exclusively to its own `mkdtemp` directory. It creates no
  sibling fixture files and mutates nothing at runtime, so its execution
  cannot alter `src/` or other test files.
- Every assertion in the file matches the currently committed source text
  exactly (message strings, guard order, error classes and sequence
  semantics quoted below), i.e. the test was written against the committed
  module and requires no source change to pass.

### Clause: no comments appear in the file

Verified by full-file read: the file contains no `//`, `/* */` or other
comment syntax; only string literals, code and blank lines.

## Traceability: named tests to fact-sheet sections

`initiatePlanning` → fact sheet section 3 (guard order 1–7), section 6
(sequence semantics), section 8 (`startExecution`/`matchExecution` shared
precondition).

`submitOwnerPlan` → fact sheet section 4 (guard order 1–10, including the
duplicate-plan guard precedence over the pending-proposal guard), section 5
(`parsePlanSubmission` strict-JSON shape and its `DomainValidationError`
class split), section 6.

`acceptOwnerPlanRevision` → fact sheet section 7 (guard order 1–6,
`acceptedTaskIds` captured before append, journal-side revalidation), section 6.

## Assertion adjudication: quoted guards, error classes, sequence semantics

Each check below quotes the committed source read in this session and the
corresponding test assertion; no contradiction was found.

1. Guard order in `initiatePlanning`: mode set check first, then
   `matchExecution`, then `requireNonEmptyString(runId, "run id")`, then
   `store.state(runId)`. The test's first throw uses a valid mode
   `"autonomous"` before `startExecution` and expects
   `FactoryCoordinatorError` `/no execution is active for this coordinator/`
   (committed `matchExecution`); the second uses mode `"supervised"` with an
   active execution and expects `/unknown planning mode "supervised"/`
   (`PLANNING_MODES = new Set(["autonomous", "plan-first", "strict-plan"])`).
   Consistent.
2. Execution mismatch: `/execution "exec-2" does not match the active
   execution "exec-1"/` — verbatim committed template in `matchExecution`.
   Consistent.
3. Unknown run class split: the test expects `FactoryStoreError`
   `/unknown run "missing-run"/`, matching the committed order documented in
   fact sheet section 3.4 — `store.state` → store `requireRun` throws
   `FactoryStoreError("unknown run \"...\"")` before the coordinator's own
   `entry === undefined` guard. Same pattern in all three tests. Consistent.
4. Non-slate/already-initiated: `planning is already initiated for run
   "fabric-initiate"` and `run "fabric-revision-draft" has no created
   planning configuration` match the committed templates verbatim, with the
   committed guard order (`state.config !== null` before the fresh-slate
   check in `initiatePlanning`; `state.config === null` first in
   `submitOwnerPlan`/`acceptOwnerPlanRevision`). Consistent.
5. Duplicate-plan precedence: the test appends a `replan_proposed` event via
   `store.append` and then expects `submitOwnerPlan` to throw
   `run "fabric-owner-plan" already carries a plan and accepts the owner
   plan only once`, not the pending-proposal message. Committed guard order
   checks `Object.keys(state.tasks).length > 0` before
   `state.replanProposal !== null`, exactly as fact sheet section 4.5 states.
   Consistent.
6. Pending-proposal guard: `/no plan revision is pending for run
   "fabric-revision"/` matches the committed `proposal === null` guard in
   `acceptOwnerPlanRevision`. Consistent.
7. Strict-JSON shape failures are `DomainValidationError` from
   `parsePlanSubmission`/helpers: `plan submission must be a JSON object`,
   `must not contain the field "notes"`, `tasks must be a non-empty array
   (of at most 256 tasks)`, `role must be pinned to "director"`,
   `plan task at index 0 title must be a non-empty bounded string`,
   `plan task at index 0 maxAttempts must be a positive integer` — each a
   verbatim committed message. The `writeScope: []`, unknown `checkIds`
   (`references unknown check id "ghost-check"`) and dependency-cycle
   (`task dependency cycle detected`) cases come after the parser and are
   `DomainValidationError` from `validateTaskNode`/`validateDependencyGraph`
   in `src/graph.ts` — committed messages confirmed. The class split
   (shape → `DomainValidationError`, run/execution state →
   `FactoryCoordinatorError`) asserted by the test matches fact sheet
   section 4.7. Consistent.
8. Sequence semantics: `/expectedSequence must be a non-negative integer/` is
   the committed `FactoryCoordinatorError` from the coordinator's
   `assertSequence` (fires before the store's identical message);
   `/stale journal sequence: current sequence is 0/` with
   `error.currentSequence === 0` matches the committed `StaleSequenceError`
   template `stale journal sequence: current sequence is ${currentSequence}`
   over a fresh run (`COALESCE(MAX(sequence), 0) === 0`). The
   `currentSequence === acceptance.sequence + 1` expectation matches the
   committed global-`AUTOINCREMENT` semantics: within this isolated database
   the `replan_proposed` insert consumes exactly the next global row id after
   the `replan_accepted` row, per fact sheet section 6. The non-integer
   `store.sequence(runId) + 0.5` case reaches `assertSequence` only because
   the proposal guard above it passes (a pending proposal exists), which the
   committed order confirms. Consistent.
9. Return shapes: `{ runId, executionId, mode, sequence }`,
   `{ runId, executionId, taskIds, sequence }`,
   `{ runId, executionId, acceptedTaskIds, sequence }` match the committed
   `PlanningInitiation`, `OwnerPlanSubmission` and `PlanRevisionAcceptance`
   interfaces exactly, with `sequence` equal to the post-append
   `runSequence(runId)` and the strict `deepEqual` including
   `sequence: store.sequence(runId)`. Consistent.
10. Post-call state expectations: `draft === false` after
    `markRunCreated` (`UPDATE runs SET draft = 0`), queued status and
    `dependsOn` projection from `applyTasksAdded`, `replanProposal` cleared
    and never-started contracts replaced/inserted with `attemptCount: 0` by
    `applyReplanAccepted`, and `state.config`/`state.roles`/`state.checks`
    projections from `applyRunCreated` (normalized via
    `normalizeRunCreationRequest` in `createRunDraft`; the test's `BASE_ROLES`
    and `UNIT_TESTS` objects carry exactly the normalized field sets, so
    `deepEqual` holds). Task ids `t1`, `t2`, `tnew`, `tnew2`, `ta`, `tb`
    satisfy the committed `ID_PATTERN`; write scopes `src/<id>/` are
    normalized relative paths; `maxAttempts: 2 <= MAX_TASK_ATTEMPTS (10)`.
    The `replan_proposed` appends via `store.append` pass the committed
    `validateReplanTasks` (queued never-started targets, known check id
    `unit-tests`, valid merged graph). Consistent.

## Verdict on the inspection scope

No assertion in `factory-coordinator.test.mjs` contradicts the committed
guards, error classes, message templates or sequence semantics quoted above,
and no assertion contradicts the fact sheet. The single inspection limitation
is that the diff-level clauses ("sole added file", "no other file modified")
require the host's git comparison, which is not available in this session.

## Owner-side execution command (single command, existing evidence collector)

The owner executes the suite through the committed evidence collector from
the repository root:

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

Per the committed collector, this runs `node --version`, `npm --version`,
the workspace bootstrap or reuse, `npm run build --workspace @kripl/core`,
`npm run build --workspace @kripl/factory-runtime` and, from
`packages/factory-runtime`, `node --test test`, which includes
`test/factory-coordinator.test.mjs` together with every other committed
suite; output is captured verbatim into `01-environment.md` … `04-suite.md`.

No result of that command exists for this record; none is quoted, none is
fabricated. The criterion `task-8r1-c1` stays manual and is accepted only by
the owner after execution.

## Non-claims

- No test, build, typecheck or collector result is claimed or implied.
- No file other than this record is added or modified by this adjudication.
- The original manual criterion is retained unchanged; nothing here converts
  it to an automatic proof.