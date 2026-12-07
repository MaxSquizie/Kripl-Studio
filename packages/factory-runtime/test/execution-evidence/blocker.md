# Blocker record: execution evidence cannot be produced from any Worker turn

This record claims no execution anywhere and fabricates no output. No command was run, no
git operation was performed, and no build/test output exists or is claimed in this session.

## Exact missing capabilities

- The restricted factory Worker session exposes only the `read`, `ls`, `write` and `edit`
  tools. No process-execution (shell/exec) tool is available.
- No git tool is available in this session.
- This run has zero registered approved check IDs, so no host Gate check can execute the
  evidence collector either.

## Consequence

Consequently no execution output — node/npm probe output, bootstrap summary, build output,
suite output, or anything else — can be produced or claimed from any Worker turn. The
collector `collect.mjs` in this directory is verified complete by static inspection
(see `element-map.md`), but it can only be executed by a host-provided capability.

## Precise host-side action required for genuine evidence

Register an owner-approved check whose absolute executable path and exact argument array
run:

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

from the repository root, and execute it through the Gate; alternatively, execute it
host-side directly and commit the four regenerated artifacts (`01-environment.md`,
`02-toolchain.md`, `03-build.md`, `04-suite.md`). Only then does genuine execution evidence
exist.