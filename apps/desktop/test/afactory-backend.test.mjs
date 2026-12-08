import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildSync } from "esbuild";

const compiled = buildSync({ entryPoints: [fileURLToPath(new URL("../src/main/afactory-backend.ts", import.meta.url))], bundle: true, platform: "node", format: "cjs", write: false }).outputFiles[0].text;
const mod = { exports: {} };
new Function("require", "module", "exports", compiled)(createRequire(import.meta.url), mod, mod.exports);
const { AfactoryBackend, AF_BINARY, parseAfactoryRequest } = mod.exports;
const target = { distribution: "Ubuntu", repository: "/home/user/repo with spaces", taskId: "test-task" };

test("native adapter captures an exact task and only executes the confirmed plan, then reports real outcome", async t => {
  const root = await mkdtemp(join(tmpdir(), "afactory-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  let captured;
  let admitted = 0;
  let approvals = 0;
  const invoke = async (distribution, executable, args) => {
    calls.push({ distribution, executable, args });
    if (executable === "/usr/bin/wslpath") {
      captured = JSON.parse(await readFile(args[2], "utf8"));
      return { code: 0, stdout: "/mnt/c/request/task.json\n", stderr: "" };
    }
    if (args[1] === "plan") return { code: 0, stdout: JSON.stringify({ schema: "af/task-inspection@25", plan_id: "plan-123" }), stderr: "" };
    return { code: 5, stdout: JSON.stringify({ state: { outcome: "gate_failed" } }), stderr: "check failed" };
  };
  const backend = new AfactoryBackend(root, invoke, async () => { approvals++; return true; }, async operation => { admitted++; return operation(); });
  await assert.rejects(backend.execute({ ...target, action: "run", planId: "unseen" }), /Capture/);
  const plan = await backend.execute({ ...target, action: "plan", goal: "implement; echo not a shell", acceptance: ["pass tests"] });
  assert.equal(plan.document.plan_id, "plan-123");
  assert.deepEqual(captured, { schema: "af.task-file/1", task_id: "test-task", kind: "implement", goal: "implement; echo not a shell", acceptance: [{ id: "criterion-1", text: "pass tests" }] });
  await assert.rejects(backend.execute({ ...target, action: "run", planId: "wrong" }), /Capture/);
  const run = await backend.execute({ ...target, action: "run", planId: "plan-123" });
  assert.equal(run.exitCode, 5);
  assert.equal(run.document.state.outcome, "gate_failed");
  assert.equal(admitted, 2);
  assert.equal(approvals, 2);
  assert.deepEqual(calls.at(-1), { distribution: "Ubuntu", executable: AF_BINARY, args: ["task", "run", "test-task", "--confirm-plan", "plan-123", "--repo", target.repository, "--json"] });
  await backend.execute({ ...target, action: "report" });
  assert.deepEqual(calls.at(-1).args, ["task", "report", "test-task", "--repo", target.repository, "--json"]);
});

test("rejects unexpected actions and unsafe targets and never executes when approval is declined", async () => {
  assert.throws(() => parseAfactoryRequest({ ...target, action: "publish" }), /action/);
  assert.throws(() => parseAfactoryRequest({ ...target, distribution: "--root", action: "status" }), /distribution/);
  assert.throws(() => parseAfactoryRequest({ ...target, repository: "/home/../repo", action: "status" }), /path/);
  const backend = new AfactoryBackend("unused", async () => { throw Error("must not invoke"); }, async () => false, async fn => fn());
  await assert.rejects(backend.execute({ ...target, action: "plan", goal: "test", acceptance: ["test"] }), /declined/);
  await assert.rejects(backend.execute({ ...target, action: "deliver", branch: "af/test-task", worktree: "/home/user/new" }), /declined/);
});


test("reopen captures a durable native plan, and recovery delegates to native continuation and gate retry", async () => {
  const calls = [];
  const backend = new AfactoryBackend("unused", async (_distribution, executable, args) => {
    assert.equal(executable, AF_BINARY);
    calls.push(args);
    return { code: 0, stdout: JSON.stringify({ schema: "af/task-inspection@25", plan_id: "restored-plan" }), stderr: "" };
  }, async () => true, async operation => operation());
  await backend.execute({ ...target, action: "inspect" });
  await backend.execute({ ...target, action: "run", planId: "restored-plan" });
  await backend.execute({ ...target, action: "retry-gate" });
  await backend.execute({ ...target, taskId: "next-task", action: "continue", previousTaskId: target.taskId });
  assert.deepEqual(calls.map(args => args.slice(0, 5)), [
    ["task", "show", "test-task", "--repo", target.repository],
    ["task", "run", "test-task", "--confirm-plan", "restored-plan"],
    ["task", "run", "test-task", "--retry-gate", "--repo"],
    ["task", "run", "next-task", "--from", "test-task"]
  ]);
});
