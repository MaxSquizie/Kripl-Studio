import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryGateRunner, FactoryGitWorkspace } from "../dist/index.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "kripl-gate-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", ...args], { cwd: source, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  await writeFile(join(source, "value.txt"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const workspace = await FactoryGitWorkspace.create(source, join(root, "store"), base);
  const attempt = await workspace.createAttempt("task", "attempt", ["value.txt"]);
  await writeFile(join(attempt.path, "value.txt"), "candidate\n");
  const candidate = await workspace.seal(attempt.id);
  return { root, workspace, candidate };
}

const check = (id, script, timeoutMs = 10000) => ({ id, executable: process.execPath, args: ["-e", script], timeoutMs });
const criterion = (id, checkId) => ({ id, description: id, proof: { kind: "check", checkId } });
const task = criteria => ({ id: "task", title: "Test", instruction: "Test", dependencies: [], allowedPaths: ["value.txt"], maxAttempts: 1, criteria });

test("approved checks run on sealed snapshot, duplicate proof uses one execution", async t => {
  const { workspace, candidate } = await fixture(t);
  const runner = new FactoryGateRunner([check("verify", "if(require('node:fs').readFileSync('value.txt','utf8')!=='candidate\\n')process.exit(2)")]);
  const report = await runner.run(workspace, task([criterion("a", "verify"), criterion("b", "verify")]), candidate.revision);
  assert.deepEqual(report.evidence, { revision: candidate.revision, results: [{ criterionId: "a", status: "passed" }, { criterionId: "b", status: "passed" }] });
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].exitCode, 0);
});

test("nonzero exits, unknown commands and manual proofs never pass", async t => {
  const { workspace, candidate } = await fixture(t);
  const runner = new FactoryGateRunner([check("bad", "console.error('failure: boundary input');process.exit(7)")]);
  const report = await runner.run(workspace, task([criterion("a", "bad"), criterion("b", "unknown"), { id: "c", description: "Owner check", proof: { kind: "manual" } }]), candidate.revision);
  assert.deepEqual(report.evidence.results.map(r => r.status), ["failed", "unavailable", "unavailable"]);
  assert.equal(report.checks[0].exitCode, 7);
  assert.match(report.evidence.results[0].diagnostic, /exit code 7/);
  assert.match(report.evidence.results[0].diagnostic, /failure: boundary input/);
  assert.equal(report.evidence.results[1].diagnostic, "not-approved");
  assert.equal(report.checks[1].reason, "not-approved");
});

test("a check that modifies its inspection is not accepted", async t => {
  const { workspace, candidate } = await fixture(t);
  const runner = new FactoryGateRunner([check("mutate", "require('node:fs').writeFileSync('value.txt','bad')"), check("verify", "if(require('node:fs').readFileSync('value.txt','utf8')!=='candidate\\n')process.exit(2)")]);
  const report = await runner.run(workspace, task([criterion("a", "mutate"), criterion("b", "verify")]), candidate.revision);
  assert.deepEqual(report.evidence.results.map(r => r.status), ["unavailable", "passed"]);
  assert.equal(report.checks[0].reason, "inspection-changed");
});

test("timeout and spawn error are unavailable rather than failures or passes", async t => {
  const { workspace, candidate, root } = await fixture(t);
  const runner = new FactoryGateRunner([
    check("slow", "setTimeout(()=>{},10000)", 300),
    { id: "missing", executable: join(root, "does-not-exist.exe"), args: [], timeoutMs: 1000 }
  ]);
  const report = await runner.run(workspace, task([criterion("a", "slow"), criterion("b", "missing")]), candidate.revision);
  assert.deepEqual(report.evidence.results.map(r => r.status), ["unavailable", "unavailable"]);
  assert.ok(report.checks.every(r => r.reason === "process-error"));
});

test("invalid registry entries and repeated criteria are rejected before execution", async t => {
  assert.throws(() => new FactoryGateRunner([{ id: "bad", executable: "node", args: [], timeoutMs: 1000 }]), /Invalid approved/);
  assert.throws(() => new FactoryGateRunner([check("a", ""), check("a", "")]), /Duplicate approved/);
  const { workspace, candidate } = await fixture(t);
  const runner = new FactoryGateRunner([]);
  await assert.rejects(runner.run(workspace, task([criterion("same", "x"), criterion("same", "y")]), candidate.revision), /Duplicate or empty/);
});

test("owner policy revocation prevents approved command execution", async t => {
  const { workspace, candidate } = await fixture(t);
  const runner = new FactoryGateRunner([check("verify", "process.exit(0)")], () => false);
  const report = await runner.run(workspace, task([criterion("a", "verify")]), candidate.revision);
  assert.equal(report.evidence.results[0].status, "unavailable");
  assert.equal(report.checks[0].reason, "policy-denied");
});
