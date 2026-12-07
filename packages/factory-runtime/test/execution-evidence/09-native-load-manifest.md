# 09 Native-loadability manifest

Task: task-5y1-load-manifest-v1

Static inspection of the complete import closure of the three test entry
files (`test/acceptance.test.mjs`, `test/factory-runtime.test.mjs`,
`test/gate.test.mjs`) and every `packages/factory-runtime/src/*.ts` module
they transitively import. No command was executed for this record; every
quote below was taken verbatim from the files on disk.

## Conclusion

The suite entrypoint `node --test test` run from `packages/factory-runtime`
requires no build step and no `dist/` directory:

- No `../dist` (or any `dist/`) specifier exists anywhere in
  `packages/factory-runtime/src` or `packages/factory-runtime/test`.
- No extensionless runtime specifier exists anywhere in
  `packages/factory-runtime/src` or `packages/factory-runtime/test`.
- No dynamic `import()` expression exists in any module of the closure or in
  any other `src/*.ts` file; all imports are static and were enumerated by
  reading each file in full.
- Every relative specifier in the closure resolves to an existing source file
  with an explicit `.ts` extension, loadable directly by Node's TypeScript
  type-stripping support without compilation.
- `package.json` `main`/`exports` point at `./dist/index.js`, but nothing in
  the test closure imports the package by name, so the `dist/` entry points
  are never consulted by `node --test test`.

Because no residual `dist/` or extensionless specifier was found, no source
correction was required for this task; there are no before/after lines to
quote.

## Closure enumeration

### test/acceptance.test.mjs

Import lines, verbatim:

```javascript
import assert from "node:assert/strict";
import test from "node:test";

import { FactoryJournal, replayJournal } from "../src/journal.ts";
```

Resolution:

- `node:assert/strict` — Node builtin.
- `node:test` — Node builtin.
- `../src/journal.ts` — `packages/factory-runtime/src/journal.ts` (explicit `.ts`, exists).

### test/factory-runtime.test.mjs

Import lines, verbatim:

```javascript
import assert from "node:assert/strict";
import test from "node:test";

import { CapacityAllocator } from "../src/allocator.ts";
import { FactoryJournal, replayJournal } from "../src/journal.ts";
```

Resolution:

- `node:assert/strict` — Node builtin.
- `node:test` — Node builtin.
- `../src/allocator.ts` — `packages/factory-runtime/src/allocator.ts` (explicit `.ts`, exists).
- `../src/journal.ts` — `packages/factory-runtime/src/journal.ts` (explicit `.ts`, exists).

### test/gate.test.mjs

Import lines, verbatim:

```javascript
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { GateError, GateRunner } from "../src/gate.ts";
```

Resolution:

- `node:assert/strict`, `node:test`, `node:child_process`, `node:crypto`,
  `node:fs/promises`, `node:os`, `node:path`, `node:util` — Node builtins.
- `../src/gate.ts` — `packages/factory-runtime/src/gate.ts` (explicit `.ts`, exists).

### src/journal.ts (imported by acceptance and factory-runtime entries)

Import lines, verbatim:

```typescript
import type {
  CandidateRevision,
  CheckDefinition,
  EvidenceOutcome,
  EvidenceRecord,
  FabricRunConfig,
  IntegrationIntent,
  OwnerAcceptance,
  RoleSettings,
  TaskNode,
  TaskState
} from "./types.ts";
import {
  DomainValidationError,
  isNormalizedRelativePath,
  validateCheckDefinition,
  validateDependencyGraph,
  validateRoleSettings,
  validateTaskNode
} from "./graph.ts";
```

Resolution:

- `./types.ts` — `packages/factory-runtime/src/types.ts` (explicit `.ts`, exists; type-only import is erased at runtime).
- `./graph.ts` — `packages/factory-runtime/src/graph.ts` (explicit `.ts`, exists).

### src/allocator.ts (imported by the factory-runtime entry)

Import lines, verbatim:

```typescript
import type { ModelDescriptor } from "@kripl/core";
import type { RoleName } from "./types.ts";
import { ROLE_NAMES } from "./types.ts";
```

Resolution:

- `@kripl/core` — workspace package `packages/core`, type-only import, erased
  by Node's type stripping; no runtime module resolution occurs and no
  compiled `dist/` artifact is loaded by the suite.
- `./types.ts` — `packages/factory-runtime/src/types.ts` (explicit `.ts`, exists).

### src/gate.ts (imported by the gate entry)

Import lines, verbatim:

```typescript
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import type { EvidenceRecord } from "./types.ts";
```

Resolution:

- `node:child_process`, `node:crypto`, `node:fs/promises`, `node:path`,
  `node:util` — Node builtins.
- `./types.ts` — `packages/factory-runtime/src/types.ts` (explicit `.ts`, exists; type-only import).

### src/graph.ts (imported transitively via journal.ts)

Import lines, verbatim:

```typescript
import type { CheckDefinition, RoleName, RoleSettings, TaskNode } from "./types.ts";
import { ROLE_NAMES } from "./types.ts";
```

Resolution:

- `./types.ts` — `packages/factory-runtime/src/types.ts` (explicit `.ts`, exists).

### src/types.ts (terminal module of the closure)

Contains no import, export-from or dynamic import statement. It is a pure
declaration and constant module with zero dependencies.

## Whole-package residual scan

All remaining `packages/factory-runtime/src/*.ts` modules and
`packages/factory-runtime/test` files were read in full. None of them is
imported by the three test entries. Their relative import specifiers use
explicit `.js` extensions (which are neither `dist/` specifiers nor
extensionless specifiers) and are outside the closure required by the
criterion; they were left unmodified:

- `src/index.ts`: `./types.js`, `./graph.js`, `./journal.js`, `./allocator.js`,
  `./store.js`, `./git-workspace.js`, `./gate.js`, `./document-limits.js`,
  `./document-detect.js`, `./document-zip.js`, `./documents.js`,
  `./document-context.js`
- `src/store.ts`: `./journal.js`, `./graph.js`, `./types.js`, `node:sqlite`
- `src/git-workspace.ts`: `./graph.js`, `./types.js` and node builtins
- `src/documents.ts`: `./document-limits.js`, `./document-detect.js` and node builtins
- `src/document-context.ts`: `./types.js`, `./documents.js`
- `src/document-detect.ts`: `./document-limits.js`, `./document-pdf.js`, `./document-zip.js`
- `src/document-pdf.ts`: `./document-limits.js`
- `src/document-zip.ts`: `./document-limits.js`
- `src/document-limits.ts`: node builtins only

Test-directory helper `test/execution-evidence/collect.mjs` imports only
Node builtins (`node:child_process`, `node:fs`, `node:path`, `node:url`) and
is not part of the `*.test.mjs` suite closure.

## Corrections

None. No `dist/` specifier and no extensionless runtime specifier exists in
`packages/factory-runtime/src` or `packages/factory-runtime/test`, so nothing
was corrected and no before/after import lines are quoted.