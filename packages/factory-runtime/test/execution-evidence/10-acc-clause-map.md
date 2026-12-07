# 10 Acceptance-criterion clause map

Task: task-5z1-clause-map-v1

Static cross-reference of clause-to-artifact locations for the two acceptance
criteria. Every quote below was taken verbatim from the committed files on
disk. This record performs no adjudication, claims no criterion passed, and
presents no unexecuted command output as executed.

## (a) Test names

File: `packages/factory-runtime/test/acceptance.test.mjs`

Four test names, quoted verbatim from the file on disk:

> test("owner acceptance is rejected when the revision is not the sealed candidate", () => {

> test("owner acceptance is rejected on failed or unavailable evidence", () => {

> test("owner acceptance is rejected when a declared command check lacks passed evidence", () => {

> test("owner acceptance is recorded when all command checks passed on the current candidate revision", () => {

## (b) Full-suite import closure without build or dist/ precondition

File: `packages/factory-runtime/test/execution-evidence/09-native-load-manifest.md`

Lines quoted verbatim that establish the closure resolves from
`packages/factory-runtime/src/*.ts` with no build or `dist/` precondition:

> The suite entrypoint `node --test test` run from `packages/factory-runtime`
> requires no build step and no `dist/` directory:

> - No `../dist` (or any `dist/`) specifier exists anywhere in
>   `packages/factory-runtime/src` or `packages/factory-runtime/test`.

> - No extensionless runtime specifier exists anywhere in
>   `packages/factory-runtime/src` or `packages/factory-runtime/test`.

> - Every relative specifier in the closure resolves to an existing source file
>   with an explicit `.ts` extension, loadable directly by Node's TypeScript
>   type-stripping support without compilation.

> - `package.json` `main`/`exports` point at `./dist/index.js`, but nothing in
>   the test closure imports the package by name, so the `dist/` entry points
>   are never consulted by `node --test test`.

## (c) Capability record: no build or suite execution occurred

Files: `packages/factory-runtime/test/execution-evidence/blocker.md` and
`packages/factory-runtime/test/execution-evidence/01-environment.md`

From `blocker.md`, quoted verbatim:

> - The restricted factory Worker session exposes only the `read`, `ls`, `write` and `edit`
>   tools. No process-execution (shell/exec) tool is available.

> - This run has zero registered approved check IDs, so no host Gate check can execute the
>   evidence collector either.

> Consequently no execution output — node/npm probe output, bootstrap summary, build output,
> suite output, or anything else — can be produced or claimed from any Worker turn.

From `01-environment.md`, quoted verbatim:

> Missing capability: command execution (shell/exec tool). No process-spawning tool is available in this agent environment, so neither probe could be run; additionally, no git tool is available, so this file is written to the worktree but not committed by this agent — the host must perform the commit during acceptance/integration.

These records establish that no build or suite execution has occurred, because
the Worker tool surface has no exec capability and this run has zero
registered approved check IDs.

## (d) journal.ts acceptance constructs

File: `packages/factory-runtime/src/journal.ts`

### Event kind

Verbatim identifier line in the `FactoryEvent` union:

> | { kind: "owner_acceptance_recorded"; taskId: string; attemptId: string; revision: string }

### applyEvent validation case

Verbatim dispatch case in `applyEvent`:

>     case "owner_acceptance_recorded":
>       applyOwnerAcceptanceRecorded(next, event);
>       break;

Verbatim validation lines in `applyOwnerAcceptanceRecorded`.

Revision binding to the sealed candidate:

>   if (!candidate || candidate.revision !== event.revision) {
>     throw new FactoryJournalError(
>       `owner acceptance revision does not match the sealed candidate for attempt "${event.attemptId}"`
>     );
>   }

Rejection on failed or unavailable evidence:

>     if (record.attemptId === event.attemptId && record.outcome !== "passed") {
>       throw new FactoryJournalError(
>         `evidence for check "${record.checkId}" on attempt "${event.attemptId}" is "${record.outcome}" and blocks acceptance`
>       );
>     }

Rejection when a command-kind check lacks passed evidence (the
`if (!check || check.kind !== "command") { continue; }` guard establishes the
command-kind restriction):

>     if (!check || check.kind !== "command") {
>       continue;
>     }

>     if (!passed) {
>       throw new FactoryJournalError(
>         `missing passed evidence for check "${checkId}" on attempt "${event.attemptId}"`
>       );
>     }

### Projection into state.acceptances

Verbatim field declaration in `FabricState`:

>   acceptances: Record<string, OwnerAcceptance>;

Verbatim projection at the end of `applyOwnerAcceptanceRecorded`:

>   state.acceptances[event.attemptId] = {
>     taskId: task.node.id,
>     attemptId: event.attemptId,
>     revision: event.revision
>   };

## (e) Owner-side execution command

File: `packages/factory-runtime/test/execution-evidence/07-final-adjudication-handoff.md`

Verbatim command line, documented as a single copy-pasteable host-side command
sequence:

> node packages/factory-runtime/test/execution-evidence/collect.mjs

The committed `packages/factory-runtime/test/execution-evidence/collect.mjs`
is the entry point that command runs. Per `07-final-adjudication-handoff.md`,
quoted verbatim:

> This one action regenerates `01-environment.md`, `02-toolchain.md`, `03-build.md` and `04-suite.md`.

`collect.mjs` exits non-zero on any stage failure, verbatim final line:

> if (failed) {
>   process.exitCode = 1;
> }

No execution of this command has occurred; none is claimed here.