# Host-run specification: producing genuine execution evidence

This file is documentation only. No command was executed to produce it, no output is
fabricated, and no execution is claimed. It specifies exactly what the owner (host) must
run to replace the placeholder artifacts in this directory with genuine evidence.

## 1. Owner-approved Gate check registration

To produce genuine execution evidence through the Factory Gate, the owner registers one
approved check with the following exact parameters:

- **Executable (absolute path):** the absolute filesystem path of the `node` executable
  the host intends to use (for example `C:\Program Files\nodejs\node.exe` on Windows, or
  the resolved `node` path from the host's environment). The Gate accepts only absolute
  executable paths; the host must supply the resolved absolute path, not the bare name
  `node`.
- **Argument array (exact):**
  ```json
  ["packages/factory-runtime/test/execution-evidence/collect.mjs"]
  ```
- **Working directory:** the repository root (the directory containing the top-level
  `package.json`, `package-lock.json`, `packages/` and `apps/`).
- **Bounded timeout recommendation:** 900000 ms (15 minutes). This matches the collector's
  own internal per-command timeout of 900000 ms and gives the two workspaces' builds plus
  the full `node --test` suite bounded room to finish; the Gate check timeout should be
  set slightly above that internal ceiling if a single outer bound is required, e.g.
  1200000 ms (20 minutes).
- **Description:** "Execute the factory execution-evidence collector; regenerates
  01-environment.md, 02-toolchain.md, 03-build.md and 04-suite.md with verbatim node/npm,
  bootstrap, build and test-suite output from packages/factory-runtime."

The collector resolves all paths from `import.meta.url`, so it works correctly regardless
of the process working directory; the repository-root working directory above is specified
so the literal command line is unambiguous.

## 2. Direct host execution fallback and required commit

The equivalent direct host command, run from the repository root, is:

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

The owner must then **commit the four regenerated artifacts**:

- `packages/factory-runtime/test/execution-evidence/01-environment.md`
- `packages/factory-runtime/test/execution-evidence/02-toolchain.md`
- `packages/factory-runtime/test/execution-evidence/03-build.md`
- `packages/factory-runtime/test/execution-evidence/04-suite.md`

These four files are overwritten by the collector on each run. Until the host runs it and
commits its output, the artifacts in this directory remain the prior blocked/placeholder
records, and no genuine execution evidence exists.

## 3. Post-run verification checklist for criterion acc-exec-evidence-v6

After the host run, verify each element below against the named artifact and section.
Every element must be present, verbatim, and free of any "not executed"/"blocked" wording.

| # | Criterion element (acc-exec-evidence-v6) | Artifact | Section that must contain it |
|---|------------------------------------------|----------|------------------------------|
| 1 | `node --version` probe output | `01-environment.md` | `### node --version` rendered run block: literal command, cwd, exit code 0, verbatim stdout/stderr |
| 2 | `npm --version` probe output | `01-environment.md` | `### npm --version` rendered run block: literal command, cwd, exit code 0, verbatim stdout/stderr; plus the npm resolution note and the `node resolvable from PATH` / `npm resolvable from PATH` flags |
| 3 | Toolchain bootstrap summary, only if bootstrap was required | `02-toolchain.md` | If dependencies were missing: the full `renderRun` block for `npm ci --ignore-scripts` plus the "Bootstrap output summary (last 60 non-empty lines)" fenced block. If dependencies were present: the explicit statement that bootstrap was not required and no bootstrap command was executed |
| 4 | Complete build output for both workspaces | `03-build.md` | `### dependency build: npm run build --workspace @kripl/core` and `### package build: npm run build --workspace @kripl/factory-runtime` rendered run blocks, both with exit code 0 and verbatim output |
| 5 | `dist/index.js` and `dist/index.d.ts` confirmed on disk with first lines | `03-build.md` | "## On-disk verification of build products" section: one line per file, `- <path>: present, first line: <line>`; `MISSING on disk` fails the check |
| 6 | Full `node --test` suite output showing every test file passing | `04-suite.md` | The `### node --test test` rendered run block: verbatim stdout/stderr with the complete suite summary and exit code 0, no failing test files |
| 7 | Complete unmodified import block of `test/factory-runtime.test.mjs` | `04-suite.md` | "## Import blocks of the pre-existing test files, quoted verbatim to prove their unmodified state" → `### test/factory-runtime.test.mjs` fenced `javascript` block |
| 8 | Complete unmodified import block of `test/gate.test.mjs` | `04-suite.md` | Same section → `### test/gate.test.mjs` fenced `javascript` block |

Additionally, no artifact may carry a `STAGE FAILED:` marker appended by the collector;
the presence of that marker means the run stopped early and later stages did not execute.
The collector exits with code 1 in that case.

## 4. Consistency audit (direct inspection only)

Performed by reading the files in this directory; no command was executed and no output is
claimed or fabricated in this audit.

### collect.mjs implements every checklist element

Verified by direct inspection of `collect.mjs` (full static closure already recorded in
`element-map.md`, which found no gap and which this audit re-confirms):

1. **Node/npm probes → 01-environment.md:** `runNode(["--version"], repoRoot)` and
   `run(["--version"], repoRoot)` produce the probes; `resolveNpm()` records the npm
   resolution strategy; `writeArtifact("01-environment.md", ...)` renders both probe runs
   with verbatim stdout/stderr, exit codes and resolvable flags; probe failure triggers
   `markFailed` and halts later stages. Implements checklist elements 1–2.
2. **Bootstrap → 02-toolchain.md:** the `dependenciesInstalled` check
   (`node_modules` and `node_modules/typescript`) selects between the explicit
   "bootstrap was not required" artifact and the `run(["ci", "--ignore-scripts"], repoRoot)`
   branch that writes the full invocation plus the last-60-non-empty-lines summary tail.
   Implements checklist element 3.
3. **Build with on-disk verification → 03-build.md:** both workspace builds are run with
   full verbatim capture; `existsSync` checks `dist/index.js` and `dist/index.d.ts`;
   `firstLineOf` quotes each present file's first line; `buildOk` requires zero exit codes,
   no spawn errors and both files present. Implements checklist elements 4–5.
4. **Suite and import blocks → 04-suite.md:** `runNode(["--test", "test"], packageDir)`
   captures the complete suite output verbatim; `extractImportBlock` reads the actual
   `test/factory-runtime.test.mjs` and `test/gate.test.mjs` sources and emits their
   complete leading import statements (including multiline statements and the blank
   separator) verbatim under the unmodified-state section. Implements checklist elements
   6–8. Direct inspection confirms `extractImportBlock` matches the current files:
   `factory-runtime.test.mjs` has a four-line leading import block and `gate.test.mjs` a
   ten-line leading import block, each terminated before the first non-import statement.

Every element of the Section 3 checklist has a corresponding collector code path and a
corresponding generated artifact section. **The collector is statically verified by
`element-map.md` and must not be rewritten.** This audit modifies nothing.

### blocker.md accurately records the current missing capability

Direct inspection confirms `blocker.md` accurately states, and still accurately states:

- The restricted factory Worker session exposes only `read`, `ls`, `write` and `edit`;
  no process-execution tool exists in a Worker turn.
- No git tool is available in the Worker session.
- Zero approved check IDs are registered in that run, so the Gate cannot execute the
  collector either.
- The consequence it records — no genuine execution evidence can be produced from any
  Worker turn, and evidence exists only after the host registers the check (Section 1) or
  runs the collector directly (Section 2) and commits the four regenerated artifacts —
  matches the present state of this directory, where the four artifacts are still the
  prior blocked placeholders.

No discrepancy was found between `blocker.md`, `element-map.md`, `collect.mjs` and this
specification. `collect.mjs`, `blocker.md`, `element-map.md` and the four evidence
artifacts are unmodified by this task.
