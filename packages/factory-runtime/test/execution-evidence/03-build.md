# Package build: blocked

Blocked by the environment probe artifact `01-environment.md`.

## Derived blocking text (verbatim from probe)

Probe findings recorded in `01-environment.md`:

- `node --version`: not executed — "Command execution tool unavailable: this agent session exposes only read, ls, write and edit tools. No shell/exec capability is provided, so `node --version` could not be run and no stdout or stderr exists."
- `npm --version`: not executed — "Command execution tool unavailable: this agent session exposes only read, ls, write and edit tools. No shell/exec capability is provided, so `npm --version` could not be run and no stdout or stderr exists."
- Missing capability: "command execution (shell/exec tool). No process-spawning tool is available in this agent environment, so neither probe could be run".

## Consequence

The build command `npm run build --workspace @kripl/factory-runtime` (and the fallback `node node_modules/typescript/bin/tsc -p tsconfig.json`) was not run: no shell execution tool is available in this agent session, so no build stdout or stderr exists to record. No build output is quoted because none was observed; none was fabricated.

`dist/index.js` and `dist/index.d.ts` could not be confirmed on disk as build products of this task: no build was executed, and their first lines are therefore not quoted. No source changes were made; nothing outside `packages/factory-runtime/test/` was changed.

This file is written to the worktree but not committed by this agent — no git tool is available in this session; the host must perform the commit during acceptance/integration.