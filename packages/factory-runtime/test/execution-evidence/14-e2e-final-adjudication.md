# 14 Corrected terminal e2e adjudication record

Task: task-5r-e2e-final-v5

This record supersedes a rejected draft whose sole defect was an inaccurate
aggregate test-count claim. Every count below was confirmed by a full read of
the current committed file in this session. This session ran no commands and
produces no execution output; no result is claimed, implied or simulated. This
record adds exactly one file and modifies no existing evidence file, test file
or source file.

## (a) Cited committed paths

- `packages/factory-runtime/test/e2e-pipeline.test.mjs`
- `packages/factory-runtime/test/execution-evidence/13-e2e-verification-handoff.md`

The cited e2e file declares exactly five `test(...)` scenarios. Verbatim
scenario names, in file order:

1. "e2e: a manual-proof task holds at acceptance and continues to integration only after a journaled owner acceptance"
2. "e2e: failed and unavailable gate evidence are never integrated and stay fail-closed"
3. "e2e: exhausted attempts journal a replan proposal that blocks dispatch until accepted or discarded without rewriting attempted contracts"
4. "e2e: the gate rejects unknown check IDs and fails closed on timeout and dirty inspection checkouts"
5. "e2e: a pinned model assignment waits for its model instead of switching and never falls back to a cloud model"

These five scenarios are built over real temporary Git repositories
(`GitWorkspaceHost.create` over `git init` fixtures) and a real
`FactorySqliteStore` database file, with a deterministic fake `AgentRuntime`
implementing the existing runtime interface. This matches the five scenarios
cited verbatim in `packages/factory-runtime/test/execution-evidence/13-e2e-verification-handoff.md`.

## (b) Manual proof kind and the expected by-design gate status

e2e-criterion-1 and e2e-criterion-2 carry proof kind manual. In a run with
zero registered approved check IDs and no Worker command-execution surface,
per `blocker.md` and `01-environment.md` in this directory, their gate status
`unavailable` is the expected by-design outcome of retained manual proof and
is not a deficiency of the committed deliverable. The committed deliverable
contains the five e2e scenarios as code; whether they pass against real
temporary Git and SQLite is established only by the owner-side execution in
section (c), not by inspection.

## (c) Retained owner-side manual action

From the repository root, the owner runs, in this exact order:

```text
npm run typecheck
npm run build
npm test
node --test packages/factory-runtime/test/e2e-pipeline.test.mjs
```

Passage of e2e-criterion-1 and e2e-criterion-2 is established only by the
owner's observed output of these commands. No output exists in this record;
none is fabricated. Until that execution occurs, both manual criteria remain
held.

## (d) Per-file test-count comparison against test-baseline-v1.md

Method: full read of each baseline quoted code block in
`packages/factory-runtime/test/execution-evidence/test-baseline-v1.md`, then
full read of each corresponding current committed file, counting `test(...)`
declarations in each. No aggregate claim is made; counts are per file.

### packages/factory-runtime/test/acceptance.test.mjs

- Baseline block: 4 `test(...)` declarations.
- Current file: 8 `test(...)` declarations.
- All four baseline test names are present verbatim in the current file:
  "owner acceptance is rejected when the revision is not the sealed candidate";
  "owner acceptance is rejected on failed or unavailable evidence";
  "owner acceptance is rejected when a declared command check lacks passed
  evidence"; "owner acceptance is recorded when all command checks passed on
  the current candidate revision".
- Counts match for the baseline tests and no baseline test was removed,
  renamed or weakened. The four additional current tests are the explicitly
  permitted extension of this file that `test-baseline-v1.md` documents
  ("except for an explicitly permitted extension of
  `packages/factory-runtime/test/acceptance.test.mjs`").

### packages/factory-runtime/test/factory-runtime.test.mjs

- Baseline block: 6 `test(...)` declarations.
- Current file: 6 `test(...)` declarations.
- All six current names match the six baseline names verbatim:
  "journal replay reproduces the projected state without external I/O";
  "journal rejects dependency cycles in task additions"; "journal rejects
  unknown check ids"; "journal freezes attempted task contracts and allows
  revising never-started tasks"; "journal fences stale attempts and
  dispatches only after dependencies integrate"; "capacity allocator leases
  entry and group capacity and restores it on release".
- Counts match per file and no test was removed, renamed or weakened.

### packages/factory-runtime/test/gate.test.mjs

- Baseline block: 7 `test(...)` declarations.
- Current file: 7 `test(...)` declarations.
- All seven current names match the seven baseline names verbatim:
  "approved commands require absolute executable paths and pass on a clean
  checkout"; "unknown check ids and model-supplied command strings never
  execute and resolve to unavailable"; "a timed-out check resolves to
  unavailable with a bounded wait"; "a missing executable resolves to
  unavailable"; "oversized check output resolves to unavailable"; "a check
  that mutates the inspection checkout resolves to unavailable"; "a nonzero
  process exit resolves to failed rather than unavailable".
- Counts match per file and no test was removed, renamed or weakened.

### Cross-check against 13-e2e-verification-handoff.md

`packages/factory-runtime/test/execution-evidence/13-e2e-verification-handoff.md`
cites exactly five scenarios for `packages/factory-runtime/test/e2e-pipeline.test.mjs`.
The full read of that file in this session confirmed exactly five
`test(...)` declarations with the same verbatim names. The counts and names
are consistent; this comparison is read-only and changes no file.

## Non-claims

- No test, build or typecheck result is claimed or implied; no command output
  exists or is fabricated.
- No criterion is marked passed; both manual criteria remain held pending
  owner-side execution with observed output.
- No existing evidence, test or source file is modified by this record.