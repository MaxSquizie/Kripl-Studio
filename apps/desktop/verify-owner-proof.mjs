import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const CONTROL_WALKTHROUGH = "apps/desktop/test/factory-host-control-walkthrough.test.mjs";
const SURFACE_WALKTHROUGH = "apps/desktop/test/factory-host-surface-walkthrough.test.mjs";

const STEPS = [
  {
    id: "build-packages",
    command: "npm run build:packages",
    args: ["run", "build:packages"]
  },
  {
    id: "desktop-typecheck",
    command: "npm run typecheck --workspace @kripl/desktop",
    args: ["run", "typecheck", "--workspace", "@kripl/desktop"]
  },
  {
    id: "desktop-build",
    command: "npm run build --workspace @kripl/desktop",
    args: ["run", "build", "--workspace", "@kripl/desktop"]
  },
  {
    id: "desktop-test",
    command: "npm test --workspace @kripl/desktop",
    args: ["test", "--workspace", "@kripl/desktop"]
  }
];

const CRITERIA = [
  {
    id: 18,
    file: SURFACE_WALKTHROUGH,
    name: "criterion-18: typed factory IPC surface accepts only bounded enumerated commands, exposes no arbitrary command, path import or credentials, and renderer isolation options stay unchanged"
  },
  {
    id: 19,
    file: CONTROL_WALKTHROUGH,
    name: "criterion-19: fenced execution control fences stale ids, holds pause and stop to task boundaries and quarantines unconfirmed termination"
  },
  {
    id: 20,
    file: CONTROL_WALKTHROUGH,
    name: "criterion-20: startup recovery reports interrupted runs, reconciles worktrees and integration intents and refuses dispatch until reconciliation completes"
  },
  {
    id: 21,
    file: SURFACE_WALKTHROUGH,
    name: "criterion-21: owner-approved check registration requires native selection and full-invocation confirmation, fails closed on native-approval or policy denial and never executes model-supplied command text"
  },
  {
    id: 22,
    file: SURFACE_WALKTHROUGH,
    name: "criterion-22: handoff of an integrated candidate requires explicit owner confirmation, is path-scoped and never implicitly modifies the user checkout, merges to main or publishes"
  },
  {
    id: 23,
    file: SURFACE_WALKTHROUGH,
    name: "criterion-23: ordinary Agent start and send stay serialized through the shared admission and are unchanged alongside Factory inference"
  }
];

function runStep(step) {
  const result = spawnSync("npm", step.args, {
    cwd: repoRoot,
    shell: process.platform === "win32",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (stdout.length > 0) {
    process.stdout.write(stdout);
  }
  if (stderr.length > 0) {
    process.stderr.write(stderr);
  }
  const status = typeof result.status === "number" ? result.status : null;
  return { id: step.id, command: step.command, status, output: stdout + stderr };
}

function matchingLines(output, name) {
  return output
    .split(/\r?\n/)
    .filter((line) => line.includes(name))
    .join("\n");
}

const missing = [CONTROL_WALKTHROUGH, SURFACE_WALKTHROUGH].filter(
  (relative) => !existsSync(join(repoRoot, relative))
);
if (missing.length > 0) {
  for (const relative of missing) {
    process.stderr.write(`missing committed walkthrough test file: ${relative}\n`);
  }
  process.exit(1);
}

const results = [];
let failed = false;
for (const step of STEPS) {
  process.stdout.write(`\n==== STEP ${step.id}: ${step.command} ====\n`);
  const result = runStep(step);
  results.push(result);
  const renderedStatus = result.status === null ? "terminated without exit status" : String(result.status);
  process.stdout.write(`==== STEP ${step.id} EXIT STATUS ${renderedStatus} ====\n`);
  if (result.status !== 0) {
    failed = true;
    break;
  }
}

const stepById = new Map(results.map((result) => [result.id, result]));
const testResult = stepById.get("desktop-test");

process.stdout.write("\n==== PER-CRITERION EVIDENCE (criteria 18-23) ====\n");
let evidenceMissing = false;
for (const criterion of CRITERIA) {
  const lines =
    testResult !== undefined && testResult.status === 0
      ? matchingLines(testResult.output, criterion.name)
      : "";
  if (lines.length === 0) {
    evidenceMissing = true;
  }
  process.stdout.write(
    [
      "",
      `---- CRITERION ${criterion.id} ----`,
      `Walkthrough file: ${criterion.file}`,
      `Named test: ${criterion.name}`,
      `Producing command: ${testResult !== undefined ? testResult.command : "npm test --workspace @kripl/desktop (not run)"}`,
      `desktop-test exit status: ${
        testResult === undefined ? "not run" : testResult.status === null ? "terminated without exit status" : String(testResult.status)
      }`,
      `Prerequisite command results: ${STEPS.filter((step) => step.id !== "desktop-test")
        .map((step) => {
          const result = stepById.get(step.id);
          if (result === undefined) {
            return `${step.id}=not run`;
          }
          return `${step.id}=${result.status === null ? "no-exit-status" : String(result.status)}`;
        })
        .join(", ")}`,
      `Verbatim test-runner lines for this test:`,
      lines.length > 0 ? lines : "(no lines captured for this test name)",
      `---- END CRITERION ${criterion.id} ----`
    ].join("\n") + "\n"
  );
}

if (failed) {
  process.stdout.write("\nOVERALL RESULT: FAIL (a step exited non-zero; see the verbatim output above)\n");
  process.exit(1);
}
if (evidenceMissing) {
  process.stdout.write(
    "\nOVERALL RESULT: FAIL (all steps exited zero but at least one criterion test line was not found in the desktop test output; see the blocks above)\n"
  );
  process.exit(1);
}
process.stdout.write(
  "\nOVERALL RESULT: ALL STEPS EXITED ZERO AND EVERY CRITERION 18-23 TEST LINE WAS CAPTURED VERBATIM ABOVE\n"
);