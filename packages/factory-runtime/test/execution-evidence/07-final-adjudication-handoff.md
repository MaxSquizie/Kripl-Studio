# 07 Final adjudication handoff

## Blocker

The restricted factory Worker sessions expose no process-execution tool, and this run has zero registered approved check IDs. Consequently the manual criterion acc-exec-evidence-v6 cannot be established by any factory-internal task and stays held pending owner adjudication.

Quoted verbatim from `01-environment.md`:

> Missing capability: command execution (shell/exec tool). No process-spawning tool is available in this agent environment, so neither probe could be run; additionally, no git tool is available, so this file is written to the worktree but not committed by this agent — the host must perform the commit during acceptance/integration.

## Owner-side resolution

Working directory: the repository root (the directory containing the top-level `package.json`, `package-lock.json`, `packages/` and `apps/`), from a clean checkout of this revision.

Single copy-pasteable host-side command sequence, verbatim from `host-run.md` and consistent with the committed `collect.mjs` entry point:

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

This one action regenerates `01-environment.md`, `02-toolchain.md`, `03-build.md` and `04-suite.md`. After the owner commits the regenerated artifacts, acc-exec-evidence-v6 becomes adjudicable on the next revision.

## Non-claims

This task performed no execution, neither reinterpreted nor fabricated any output quoted in the existing artifacts, and does not claim the acceptance criterion passed.