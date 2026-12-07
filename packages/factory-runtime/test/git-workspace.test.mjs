import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryGitWorkspace } from "../dist/index.js";

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "kripl-git-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const source = join(root, "source");
  const storage = join(root, "storage");
  await mkdir(join(source, "src"), { recursive: true });
  git(source, "init", "-b", "main");
  await writeFile(join(source, "src", "a.txt"), "a\n");
  await writeFile(join(source, "src", "b.txt"), "b\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "base");
  const base = git(source, "rev-parse", "HEAD");
  await writeFile(join(source, "src", "a.txt"), "uncommitted\n");
  await writeFile(join(source, "private.txt"), "not tracked\n");
  const before = git(source, "status", "--porcelain");
  const refs = git(source, "show-ref");
  const workspace = await FactoryGitWorkspace.create(source, storage, base);
  return { root, source, storage, base, before, refs, workspace };
}

function gate(revision, status = "passed") {
  return { revision, results: [{ criterionId: "test", status }] };
}
function judge(revision, judgeId = "judge", verdict = "accept") {
  return { revision, judgeId, verdict, findings: verdict === "accept" ? [] : ["defect"] };
}
function verified(candidate) {
  return {
    definition: {
      id: candidate.taskId, title: candidate.taskId, instruction: "Implement",
      dependencies: [], allowedPaths: ["src/"], maxAttempts: 2,
      criteria: [{ id: "test", description: "Test", proof: { kind: "check", checkId: "test" } }]
    },
    status: "verified", attempts: 1, attemptId: candidate.attemptId, workerId: "worker",
    candidateRevision: candidate.revision, gate: gate(candidate.revision), judge: judge(candidate.revision)
  };
}
async function candidate(ws, id, file, text) {
  const attempt = await ws.createAttempt(id, "attempt-" + id, ["src/"]);
  await writeFile(join(attempt.path, "src", file), text);
  return ws.seal(attempt.id);
}
async function integrate(ws, candidate) {
  const task = verified(candidate);
  const prepared = await ws.prepareIntegration(candidate.id, task);
  assert.equal(prepared.kind, "ready");
  const i = prepared.integration;
  await ws.promoteIntegration(i.id, task, gate(i.revision), judge(i.revision));
  return i.revision;
}

test("private clone excludes dirty source and preserves source checkout, index and refs", async t => {
  const f = await fixture(t);
  const attempt = await f.workspace.createAttempt("a", "attempt-a", ["src/a.txt"]);
  assert.equal(await readFile(join(attempt.path, "src", "a.txt"), "utf8"), "a\n");
  await assert.rejects(readFile(join(attempt.path, "private.txt")), /ENOENT/);
  assert.equal(git(attempt.path, "remote"), "");
  await writeFile(join(attempt.path, "src", "a.txt"), "implemented\n");
  const c = await f.workspace.seal(attempt.id);
  assert.deepEqual(c.changes, [{ path: "src/a.txt", status: "modified" }]);
  assert.match(await f.workspace.candidateDiff(c.id, "src/a.txt"), /\+implemented/);
  await assert.rejects(f.workspace.candidateDiff(c.id, "src/b.txt"), /not part/);
  await integrate(f.workspace, c);
  assert.equal(git(f.source, "rev-parse", "HEAD"), f.base);
  assert.equal(git(f.source, "status", "--porcelain"), f.before);
  assert.equal(git(f.source, "show-ref"), f.refs);
  assert.equal(git(f.source, "worktree", "list", "--porcelain").split("worktree ").length, 2);
});

test("rejects out-of-scope edits, unsafe scopes and changed attempt HEAD", async t => {
  const f = await fixture(t);
  const ws = f.workspace;
  await assert.rejects(ws.createAttempt("x", "bad", ["../outside"]), /path/);
  const a = await ws.createAttempt("a", "a", ["src/a.txt"]);
  await writeFile(join(a.path, "src", "b.txt"), "not permitted\n");
  await assert.rejects(ws.seal(a.id), /outside task scope/);
  assert.equal(await ws.resultRevision(), f.base);
  const b = await ws.createAttempt("b", "b", ["src/"]);
  git(b.path, "commit", "--allow-empty", "-m", "unexpected");
  await assert.rejects(ws.seal(b.id), /base revision/);
});

test("parallel independent candidates integrate without losing either change", async t => {
  const f = await fixture(t);
  const a = await candidate(f.workspace, "a", "a.txt", "a changed\n");
  const b = await candidate(f.workspace, "b", "b.txt", "b changed\n");
  assert.equal(a.baseRevision, b.baseRevision);
  await integrate(f.workspace, a);
  const result = await integrate(f.workspace, b);
  const i = await f.workspace.createInspection(result);
  assert.equal(await readFile(join(i.path, "src", "a.txt"), "utf8"), "a changed\n");
  assert.equal(await readFile(join(i.path, "src", "b.txt"), "utf8"), "b changed\n");
  await f.workspace.assertInspectionClean(i.id);
  await f.workspace.removeInspection(i.id);
});

test("conflicts do not advance result ref", async t => {
  const f = await fixture(t);
  const a = await candidate(f.workspace, "a", "a.txt", "first\n");
  const b = await candidate(f.workspace, "b", "a.txt", "second\n");
  const head = await integrate(f.workspace, a);
  assert.deepEqual(await f.workspace.prepareIntegration(b.id, verified(b)), { kind: "conflict" });
  assert.equal(await f.workspace.resultRevision(), head);
});

test("promotion requires new revision proof, independent judge and unchanged head", async t => {
  const f = await fixture(t);
  const ws = f.workspace;
  const a = await candidate(ws, "a", "a.txt", "first\n");
  const b = await candidate(ws, "b", "b.txt", "second\n");
  const task = verified(a);
  await assert.rejects(ws.prepareIntegration(a.id, { ...task, attemptId: "stale" }), /verified task attempt/);
  await assert.rejects(ws.prepareIntegration(a.id, { ...task, gate: undefined }), /evidence missing/);
  const p = await ws.prepareIntegration(a.id, task);
  const i = p.integration;
  assert.notEqual(i.revision, a.revision);
  await assert.rejects(ws.promoteIntegration(i.id, task, gate(a.revision), judge(i.revision)), /Stale gate/);
  await assert.rejects(ws.promoteIntegration(i.id, task, gate(i.revision, "failed"), judge(i.revision)), /proof failed/);
  await assert.rejects(ws.promoteIntegration(i.id, task, gate(i.revision), judge(i.revision, "worker")), /independent/);
  await integrate(ws, b);
  await assert.rejects(ws.promoteIntegration(i.id, task, gate(i.revision), judge(i.revision)), /head changed/);
  assert.equal((await ws.prepareIntegration(a.id, task)).kind, "ready");
});

test("inspection checks revision and tracked or untracked mutations", async t => {
  const f = await fixture(t);
  const c = await candidate(f.workspace, "a", "a.txt", "first\n");
  const i = await f.workspace.createInspection(c.revision);
  await f.workspace.assertInspectionClean(i.id);
  await writeFile(join(i.path, "unexpected.txt"), "modified\n");
  await assert.rejects(f.workspace.assertInspectionClean(i.id), /worktree changed/);
  await assert.rejects(f.workspace.removeInspection(i.id), /failed/);
});

test("storage inside source is refused", async t => {
  const f = await fixture(t);
  await assert.rejects(FactoryGitWorkspace.create(f.source, join(f.source, "unsafe"), f.base), /outside the source/);
  await assert.rejects(stat(join(f.source, "unsafe")), /ENOENT/);
});

test("reopen preserves committed result and refuses unrelated or invalid storage", async t => {
  const f = await fixture(t);
  const c = await candidate(f.workspace, "a", "a.txt", "persisted\n");
  const head = await integrate(f.workspace, c);
  const reopened = await FactoryGitWorkspace.reopen(f.workspace.root, f.storage, f.base);
  assert.equal(await reopened.resultRevision(), head);
  const next = await reopened.createAttempt("next", "attempt-next", ["src/"]);
  assert.equal(await readFile(join(next.path, "src", "a.txt"), "utf8"), "persisted\n");
  await assert.rejects(FactoryGitWorkspace.reopen(f.source, f.storage, f.base), /workspace root/);
  git(join(f.workspace.root, "repository"), "remote", "add", "unexpected", f.source);
  await assert.rejects(FactoryGitWorkspace.reopen(f.workspace.root, f.storage, f.base), /unexpected remotes/);
});


test("result bundle preserves the integrated history and excludes unintegrated attempts without touching the source", async t => {
  const f = await fixture(t);
  const c = await candidate(f.workspace, "a", "a.txt", "integrated\n");
  const revision = await integrate(f.workspace, c);
  await candidate(f.workspace, "b", "b.txt", "unintegrated\n");
  const destination = join(f.root, "result.bundle");
  assert.equal(await f.workspace.exportResultBundle(destination, revision), revision);
  assert.match(git(f.source, "bundle", "list-heads", destination), new RegExp("^" + revision + " refs/heads/kripl-factory-result$"));
  const cloned = join(f.root, "exported");
  git(f.root, "clone", "-b", "kripl-factory-result", destination, cloned);
  assert.equal(git(cloned, "rev-parse", "HEAD"), revision);
  assert.equal(await readFile(join(cloned, "src", "a.txt"), "utf8"), "integrated\n");
  assert.equal(await readFile(join(cloned, "src", "b.txt"), "utf8"), "b\n");
  await assert.rejects(f.workspace.exportResultBundle(destination, revision), /EEXIST/);
  await assert.rejects(f.workspace.exportResultBundle(join(f.root, "stale.bundle"), f.base), /changed/);
  assert.equal(git(f.source, "status", "--porcelain"), f.before);
  assert.equal(git(f.source, "show-ref"), f.refs);
});
