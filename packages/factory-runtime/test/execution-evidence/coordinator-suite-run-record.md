# Coordinator suite run record

Task: task-8f7-exec-evidence-v1

This record documents the attempted execution of the factory-runtime
acceptance suite (including the coordinator-module load) through the
committed deterministic evidence collector, together with the exact outcome
of that attempt. No source file, test file or existing evidence file is
modified by this record; this file is the only addition. This record does
not assert criterion passage.

## Outcome: execution genuinely impossible in this environment

The collector `packages/factory-runtime/test/execution-evidence/collect.mjs`
exists and was read in full in this session, but it was NOT executed. No
command of any kind was run in this session.

Exact failure text for this session (verbatim, no fabrication):

```text
Command execution tool unavailable: this agent session exposes only read, ls, write and edit tools. No shell/exec capability is provided, so the evidence collector `node packages/factory-runtime/test/execution-evidence/collect.mjs` could not be run, and the underlying suite command `node --test test/*.test.mjs` (the registered `test` script of packages/factory-runtime) could not be run either. No stdout, no stderr and no exit code exists for this record. No per-file executed pass/fail counts exist; none are stated. Nothing was fabricated. Additionally, no git tool is available in this session, so this record file is written to the worktree but not committed by this agent; the host performs the commit during acceptance/integration, per the task framing.
```

This matches the standing capability record for this evidence directory
(`blocker.md`, `01-environment.md`, `tool-surface-log.md`), which remain
unmodified.

## Verbatim command that would have produced the requested evidence

From the repository root, exactly as specified by `host-run.md` and
`blocker.md` in this directory:

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

The collector internally runs, with verbatim output capture into
`01-environment.md`, `02-toolchain.md`, `03-build.md` and `04-suite.md`:

```text
node --version
npm --version
npm run build --workspace @kripl/core
npm run build --workspace @kripl/factory-runtime
node --test test
```

The last command runs from `packages/factory-runtime` (the collector's
`runNode(["--test", "test"], packageDir)` call) and is equivalent to the
registered workspace script `node --test test/*.test.mjs` from
`packages/factory-runtime/package.json`, covering every `*.test.mjs` file
listed below, including the coordinator-module load entries
(`coordinator.test.mjs`, `pipeline-integration.test.mjs`,
`e2e-pipeline.test.mjs`).

No output block for any of these commands exists for this record; none is
quoted because none was observed; none was fabricated.

## Coordinator module load: committed module graph (static, read-only)

The suite entries that load the coordinator module import, verbatim from
`packages/factory-runtime/test/coordinator.test.mjs`:

```javascript
import assert from "node:assert/strict";
import test from "node:test";

import { FactoryJournal, replayJournal } from "../src/journal.ts";
import { deriveAcceptancePhase, nextIntegrationStep, parseJudgeReview } from "../src/coordinator.ts";
```

Static verification performed in this session by full file reads:

- `packages/factory-runtime/src/coordinator.ts` exists and exports
  `parseJudgeReview`, `deriveAcceptancePhase` and `nextIntegrationStep`
  (export declarations confirmed verbatim in the file).
- `packages/factory-runtime/src/coordinator.ts` imports only
  `./journal.ts` (type-only), `./types.ts` (type-only) and `./graph.ts`,
  all present in `packages/factory-runtime/src/`.
- `packages/factory-runtime/test/pipeline-integration.test.mjs` imports
  `../src/journal.ts` and `../src/coordinator.ts`; both exist.
- `packages/factory-runtime/test/e2e-pipeline.test.mjs` imports
  `../src/allocator.ts`, `../src/coordinator.ts`, `../src/gate.ts`,
  `../src/git-workspace.ts`, `../src/journal.ts`, `../src/store.ts`; all
  six files exist in `packages/factory-runtime/src/`.
- All relative specifiers use explicit `.ts` extensions, so per the
  committed native-load manifest (`09-native-load-manifest.md`) the suite
  loads through Node's TypeScript type stripping with no `dist/` build
  step; this pattern is unchanged by the current tree state.

## Per-file test-declaration counts (static; NOT executed results)

The following counts are static counts of `test(...)` declarations obtained
by full read of each committed file in this session, using the same
read-and-count method documented in `14-e2e-final-adjudication.md`. They
are declaration counts of the committed suite graph, not pass/fail results
of an executed run. No executed per-file counts exist for this record.

| File | `test(...)` declarations |
|------|--------------------------|
| `test/acceptance.test.mjs` | 8 |
| `test/coordinator.test.mjs` | 8 |
| `test/e2e-pipeline.test.mjs` | 5 |
| `test/factory-runtime.test.mjs` | 6 |
| `test/gate.test.mjs` | 7 |
| `test/pipeline-integration.test.mjs` | 4 |
| `test/replan.test.mjs` | 4 |
| Total | 42 |

The five `e2e-pipeline.test.mjs` scenario names are unchanged from the
names quoted in `13-e2e-verification-handoff.md` and
`14-e2e-final-adjudication.md`; each was confirmed present verbatim in the
current file in this session.

## Host-side path to genuine evidence

Unchanged from the committed `host-run.md` specification: the host runs

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

from the repository root (or registers it as an owner-approved Gate check
per `host-run.md` section 1) and commits the regenerated artifacts. Until
that occurs, no genuine executed suite evidence exists, and this record
documents only the failure text above plus the static facts.

## Non-claims

- No test, build, typecheck or collector result is claimed or implied.
- No criterion is marked passed; the manual criterion
  `task-8f7-c1` is satisfied only if the host accepts this failure-text
  record as its stated alternate branch.
- No existing file is modified by this record; this is the single added
  file within the allowed path
  `packages/factory-runtime/test/execution-evidence/coordinator-suite-run-record.md`.