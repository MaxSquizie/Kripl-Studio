# Element map: collect.mjs static closure verification

Verified by direct inspection of `packages/factory-runtime/test/execution-evidence/collect.mjs`
against every evidence element required by `acc-exec-evidence-v6`. One execution of the
collector from the repository root
(`node packages/factory-runtime/test/execution-evidence/collect.mjs`) emits each element
below. All paths in the collector are resolved from `import.meta.url`
(`evidenceDir`, `packageDir`, `repoRoot`), and all npm/node commands are spawned with
`cwd` set to the repository root or the package directory, so the run location does not
affect correctness. No element was found missing or malformed; the collector is unmodified
by this verification pass.

## 1. Node and npm version probe output -> 01-environment.md

- Collector code:
  - `runNode(["--version"], repoRoot)` and `run(["--version"], repoRoot)` (probe execution).
  - `resolveNpm()`: uses `npm` from PATH on non-Windows; on Windows prefers the bundled
    `npm-cli.js` next to `node.exe` (`process.execPath` + `npm-cli.js`), falling back to
    `npm.cmd` via shell. The chosen resolution is recorded.
  - `renderRun()` renders each probe with the literal command line, cwd, exit code, signal,
    spawn error, and full verbatim stdout and stderr.
- Generated artifact section: `01-environment.md`, written by `writeArtifact("01-environment.md", ...)`
  as `renderRun("node --version", nodeProbe)` and `renderRun("npm --version", npmProbe)`,
  preceded by the npm resolution note and followed by `node resolvable from PATH` /
  `npm resolvable from PATH` flags. On probe failure, `markFailed("01-environment.md")`
  appends the actual failure state and halts later stages.

## 2. Toolchain bootstrap summary when bootstrap was required -> 02-toolchain.md

- Collector code: the `else` branch after the `dependenciesInstalled` check
  (`existsSync(nodeModulesDir) && existsSync(typescriptDir)`). When dependencies are
  missing it runs `run(["ci", "--ignore-scripts"], repoRoot)` (i.e. `npm ci
  --ignore-scripts` from the repository root), filters non-empty output lines, and keeps
  the last 60 as the summary tail. When dependencies are already installed, the artifact
  states explicitly that bootstrap was not required and no bootstrap command was executed.
- Generated artifact section: `02-toolchain.md`, written by `writeArtifact("02-toolchain.md", ...)`:
  full `renderRun("npm bootstrap: npm ci --ignore-scripts", bootstrap)` plus the
  "Bootstrap output summary (last 60 non-empty lines)" fenced block. Nonzero exit or spawn
  error triggers `markFailed("02-toolchain.md")`.

## 3. Complete build output with on-disk presence and first-line quotes -> 03-build.md

- Collector code: `run(["run", "build", "--workspace", "@kripl/core"], repoRoot)` and
  `run(["run", "build", "--workspace", "@kripl/factory-runtime"], repoRoot)` for the full
  build outputs; `existsSync(distIndexJs)` / `existsSync(distIndexDts)` for on-disk presence
  of `dist/index.js` and `dist/index.d.ts`; `firstLineOf(filePath)` for the quoted first
  line of each present file. (`tsconfig.base.json` sets `declaration: true`, so the
  `@kripl/factory-runtime` build genuinely emits `dist/index.d.ts`.)
- Generated artifact section: `03-build.md`, written by `writeArtifact("03-build.md", ...)`:
  `renderRun` blocks for both builds ("dependency build: ..." and "package build: ..."),
  then the "## On-disk verification of build products" section built from `distSection`,
  which prints `- <path>: present, first line: <line>` or `- <path>: MISSING on disk`.
  `buildOk` requires both exit codes zero, no spawn errors, and both files present;
  otherwise `markFailed("03-build.md")`.

## 4. Full node --test suite summary -> 04-suite.md

- Collector code: `runNode(["--test", "test"], packageDir)` executes `node --test test`
  inside `packages/factory-runtime` via `process.execPath` (no PATH dependence);
  `renderRun("node --test test", suite)` renders the complete verbatim stdout and stderr,
  which include the full TAP/spec suite summary (per-test pass/fail counts and totals).
- Generated artifact section: `04-suite.md`, written by `writeArtifact("04-suite.md", ...)`:
  "Complete suite output captured verbatim." followed by the `renderRun` block. A nonzero
  exit or spawn error triggers `markFailed("04-suite.md")`.

## 5. Verbatim complete import blocks of unmodified test files -> 04-suite.md

- Collector code: `extractImportBlock(readFileSync(runtimeTestPath, "utf8"))` and
  `extractImportBlock(readFileSync(gateTestPath, "utf8"))`, where the paths are
  `packages/factory-runtime/test/factory-runtime.test.mjs` and
  `packages/factory-runtime/test/gate.test.mjs`. `extractImportBlock` walks the source
  line by line from the top, captures every leading `import` statement (including
  multiline statements terminated by `;`) and internal blank lines, and stops at the first
  non-import, non-blank line; trailing blank lines are trimmed. Direct inspection against
  the current files confirms it captures the complete import block of
  `factory-runtime.test.mjs` (lines 1-4: the two single-line imports, the blank separator,
  and the `../dist/index.js` import) and of `gate.test.mjs` (lines 1-10: the eight
  single-line imports, the blank separator, and the `GateError, GateRunner` import), with
  no source lines added, removed or altered.
- Generated artifact section: `04-suite.md`, "## Import blocks of the pre-existing test
  files, quoted verbatim to prove their unmodified state", with each block emitted in its
  own fenced `javascript` block under the headings `### test/factory-runtime.test.mjs`
  and `### test/gate.test.mjs`.

## Conclusion

Every required evidence element has a corresponding collector code section and a
corresponding generated artifact section. The collector was not modified: no gap was found.
This verification is static only; no command was executed and no git operation was performed
in this session (see `blocker.md`).