# 13 E2E verification-evidence record and owner-side handoff

Task: task-5r-e2e-x2

This record is a static citation and handoff artifact. It was produced by
read-only inspection of the committed tree only. This worker session exposes
only the `read`, `ls`, `write` and `edit` tools; it has no command-execution,
shell, git or process tool surface, and this run has zero registered approved
check IDs. This is the standing condition recorded in `blocker.md` in this
directory and it holds unchanged for this task. No command was run, no gate
check was executed, and no test result is claimed anywhere in this record.
Nothing here is presented as executed output; no evidence of passage is
fabricated or simulated. This record adds exactly one file and modifies no
existing evidence file, test file or source file.

## 1. Cited committed test file and its five scenarios

Cited file (by path): `packages/factory-runtime/test/e2e-pipeline.test.mjs`

The file declares exactly five `test(...)` scenarios. Verbatim scenario names,
in file order:

1. "e2e: a manual-proof task holds at acceptance and continues to integration only after a journaled owner acceptance"
2. "e2e: failed and unavailable gate evidence are never integrated and stay fail-closed"
3. "e2e: exhausted attempts journal a replan proposal that blocks dispatch until accepted or discarded without rewriting attempted contracts"
4. "e2e: the gate rejects unknown check IDs and fails closed on timeout and dirty inspection checkouts"
5. "e2e: a pinned model assignment waits for its model instead of switching and never falls back to a cloud model"

Local import paths cited in the file, verbatim:

- `../src/allocator.ts`
- `../src/coordinator.ts`
- `../src/gate.ts`
- `../src/git-workspace.ts`
- `../src/journal.ts`
- `../src/store.ts`

Platform imports cited in the file, verbatim: `node:assert/strict`,
`node:test`, `node:child_process`, `node:crypto`, `node:fs/promises`,
`node:os`, `node:path`, `node:util`.

## 2. Execution boundary and non-claim

This session cannot execute anything and makes no execution claim. It has not
run `npm test`, the factory-runtime suite, the cited e2e file, a build, a
typecheck, a git command or any process. The cited e2e file's scenarios are
therefore cited as committed code, not as passing tests. Whether they pass is
established only by the owner-side execution in section 3 and its observed
results. The pre-existing blocker record `blocker.md` remains the authoritative
statement of the missing capabilities and the host-side action required for
genuine execution evidence; it is not modified by this record.

## 3. Owner-side verification handoff

The owner should run the following commands from the repository root (the
directory containing the top-level `package.json` with the registered
workspace scripts, verified by inspection of the committed `package.json`),
in this exact order:

```text
npm run typecheck
npm run build
npm test
node --test packages/factory-runtime/test/e2e-pipeline.test.mjs
```

The first three are the registered root scripts. The fourth is the
single-file factory-runtime invocation for the cited e2e file, matching the
pattern of the workspace `test` script (`node --test test/*.test.mjs` run
from `packages/factory-runtime/`), expressed here from the repository root.
Only the owner's actual execution and its observed output establish passage;
this record substitutes for none of it.

## 4. Static consistency audit

Method: full read of the committed `packages/factory-runtime/test/e2e-pipeline.test.mjs`
in this session, then a literal-string comparison of each quoted name and
import path below against the read file content. Result per item:

- Scenario 1 name: literal string present in the file. Consistent.
- Scenario 2 name: literal string present in the file. Consistent.
- Scenario 3 name: literal string present in the file. Consistent.
- Scenario 4 name: literal string present in the file. Consistent.
- Scenario 5 name: literal string present in the file. Consistent.
- `../src/allocator.ts`: present in the file's import statement. Consistent.
- `../src/coordinator.ts`: present in the file's import statement. Consistent.
- `../src/gate.ts`: present in the file's import statement. Consistent.
- `../src/git-workspace.ts`: present in the file's import statement. Consistent.
- `../src/journal.ts`: present in the file's import statement. Consistent.
- `../src/store.ts`: present in the file's import statement. Consistent.
- The eight `node:` platform imports listed in section 1: each present
  verbatim in the file. Consistent.

Cross-checks performed by directory inspection:

- All six cited `../src/` targets exist as files in
  `packages/factory-runtime/src/` (`allocator.ts`, `coordinator.ts`,
  `gate.ts`, `git-workspace.ts`, `journal.ts`, `store.ts`).
- The file count of `test(...)` declarations in the cited file is exactly
  five, matching section 1; no sixth scenario exists.

Limitations: this audit compares against the file as read in this session,
which is the committed working-tree content; it is not a `git show` or
`git diff` confirmation, which this session cannot perform. The owner can
independently confirm with Git.

## Non-claims

- No test, build or typecheck result is claimed or implied.
- No criterion is marked passed.
- No existing file is changed by this record; `blocker.md` and every other
  evidence, test and source file remain untouched.