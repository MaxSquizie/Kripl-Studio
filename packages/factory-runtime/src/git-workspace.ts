import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, lstat, copyFile, rm } from "node:fs/promises";
import { constants } from "node:fs";

import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { FactoryGateEvidence, FactoryJudgeEvidence, FactoryTaskState, FactoryCandidateRecord, FactoryChangedFile } from "@kripl/core";
import { assertIntegrationEvidence } from "./task-journal.js";

const exec = promisify(execFile);
const RESULT_REF = "refs/heads/kripl-factory-result";
const TIMEOUT = 120_000;
const MAX_OUTPUT = 8 * 1024 * 1024;

export interface FactoryWorktree {
  id: string;
  path: string;
  baseRevision: string;
  taskId: string;
  attemptId: string;
}

export interface FactoryFileChange {
  path: string;
  status: "added" | "modified" | "deleted";
}

export interface FactoryCandidate {
  id: string;
  taskId: string;
  attemptId: string;
  baseRevision: string;
  revision: string;
  changes: FactoryFileChange[];
}

export interface FactoryIntegration {
  id: string;
  candidateId: string;
  previousRevision: string;
  revision: string;
}

export type FactoryIntegrationPreparation =
  | { kind: "ready"; integration: FactoryIntegration }
  | { kind: "conflict" };

export interface FactoryInspection {
  id: string;
  path: string;
  revision: string;
}

class GitError extends Error {
  constructor(readonly code: unknown, command: string) {
    super("Git " + command + " failed (" + String(code ?? "unknown") + ")");
  }
}

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function oid(value: string): string {
  ensure(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value), "Expected an exact Git object ID");
  return value;
}

function safePath(value: string): string {
  ensure(typeof value === "string" && value.length > 0 && value.length <= 32768, "Invalid repository path");
  ensure(!/[\\:\x00-\x1f\x7f<>|?*"]/.test(value), "Non-portable repository path");
  for (const part of value.split("/")) {
    ensure(part && part !== "." && part !== ".." && part.toLowerCase() !== ".git" &&
      !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
      "Non-portable repository path");
  }
  return value;
}

function scope(paths: readonly string[]): string[] {
  return [...new Set(paths.map(value => value.endsWith("/") ? safePath(value.slice(0, -1)) + "/" : safePath(value)))];
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

async function prospectivePath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    ensure(parent !== absolute, "Cannot resolve storage path");
    return resolve(await prospectivePath(parent), relative(parent, absolute));
  }
}

function splitNull(output: Buffer): string[] {
  if (!output.length) return [];
  const text = output.toString("utf8");
  ensure(Buffer.from(text, "utf8").equals(output) && text.endsWith("\0"), "Invalid Git path encoding");
  return text.slice(0, -1).split("\0");
}

function parseChanges(output: Buffer, paths: readonly string[]): FactoryFileChange[] {
  const parts = splitNull(output);
  ensure(parts.length % 2 === 0, "Invalid raw diff");
  const result: FactoryFileChange[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const header = /^:([0-7]{6}) ([0-7]{6}) [a-f0-9]+ [a-f0-9]+ ([AMD])$/.exec(parts[i]!);
    ensure(header, "Unsupported Git change");
    const path = safePath(parts[i + 1]!);
    ensure(["000000", "100644", "100755"].includes(header[1]!) &&
      ["000000", "100644", "100755"].includes(header[2]!), "Symlink or submodule changes are unsupported");
    ensure(paths.some(prefix => prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix), "Change outside task scope: " + path);
    result.push({ path, status: header[3] === "A" ? "added" : header[3] === "D" ? "deleted" : "modified" });
  }
  return result;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
}

async function git(cwd: string, args: string[], hooks: string): Promise<Buffer> {
  try {
    const result = await exec("git", [
      "-c", "core.hooksPath=" + hooks,
      "-c", "core.autocrlf=false",
      "-c", "core.fsmonitor=false",
      "-c", "core.protectNTFS=true",
      "-c", "core.protectHFS=true",
      "-c", "user.name=Kripl Factory",
      "-c", "user.email=kripl-factory@localhost",
      "-c", "commit.gpgSign=false",
      "--literal-pathspecs",
      ...args
    ], { cwd, env: gitEnv(), encoding: "buffer", timeout: TIMEOUT, maxBuffer: MAX_OUTPUT, windowsHide: true });
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
    const category = /dubious ownership/i.test(stderr) ? "dubious ownership"
      : /unable to access|bad config|invalid config/i.test(stderr) ? "configuration inaccessible"
      : /not a git repository/i.test(stderr) ? "not a repository"
      : /permission denied|access is denied/i.test(stderr) ? "permission denied"
      : /invalid argument/i.test(stderr) ? "invalid argument"
      : "";
    throw new GitError(code, (args[0] ?? "command") + (category ? " [" + category + "]" : ""));
  }
}

type AttemptEntry = { worktree: FactoryWorktree; allowedPaths: string[]; candidateId?: string };

export class FactoryGitWorkspace {
  private readonly attempts = new Map<string, AttemptEntry>();
  private readonly candidates = new Map<string, FactoryCandidate>();
  private readonly candidateScopes = new Map<string, string[]>();
  private readonly integrations = new Map<string, FactoryIntegration>();
  private readonly inspections = new Map<string, FactoryInspection>();
  private queue: Promise<void> = Promise.resolve();

  private constructor(
    readonly root: string,
    private readonly repository: string,
    private readonly hooks: string,
    readonly baseRevision: string
  ) {}

  static async resolveBase(sourcePath: string): Promise<string> {
    const source = await realpath(sourcePath);
    const root = (await git(source, ["rev-parse", "--show-toplevel"], "/dev/null")).toString("utf8").trim();
    ensure(relative(source, await realpath(root)) === "", "Expected source repository root");
    return oid((await git(source, ["rev-parse", "--verify", "HEAD^{commit}"], "/dev/null")).toString("utf8").trim());
  }

  static async create(sourcePath: string, storageRoot: string, baseRevision: string): Promise<FactoryGitWorkspace> {
    oid(baseRevision);
    const source = await realpath(sourcePath);
    const plannedStorage = await prospectivePath(storageRoot);
    ensure(!within(source, plannedStorage), "Factory storage must be outside the source checkout");
    const noHooks = "/dev/null";
    const sourceRoot = (await git(source, ["rev-parse", "--show-toplevel"], noHooks)).toString("utf8").trim();
    ensure(relative(source, await realpath(sourceRoot)) === "", "Expected source repository root");
    const common = (await git(source, ["rev-parse", "--path-format=absolute", "--git-common-dir"], noHooks)).toString("utf8").trim();
    const commonRoot = await realpath(common);
    ensure(!within(commonRoot, plannedStorage), "Factory storage must be outside source Git metadata");
    const type = (await git(source, ["cat-file", "-t", baseRevision], noHooks)).toString("utf8").trim();
    ensure(type === "commit", "Factory base must be a commit");
    await mkdir(plannedStorage, { recursive: true });
    const storage = await realpath(plannedStorage);
    ensure(relative(storage, plannedStorage) === "", "Storage path changed");
    const root = await mkdtemp(join(storage, "factory-"));
    const hooks = join(root, "hooks");
    await mkdir(hooks);
    const repository = join(root, "repository");
    await git(root, ["clone", "--no-local", "--no-checkout", "--no-tags", "--", source, repository], hooks);
    try {
      await git(repository, ["cat-file", "-e", baseRevision + "^{commit}"], hooks);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      await git(repository, ["fetch", "--no-tags", "--", source, baseRevision], hooks);
    }
    await git(repository, ["update-ref", RESULT_REF, baseRevision, "0".repeat(baseRevision.length)], hooks);
    await git(repository, ["remote", "remove", "origin"], hooks);
    return new FactoryGitWorkspace(root, repository, hooks, baseRevision);
  }

  static async reopen(rootPath: string, storageRoot: string, baseRevision: string): Promise<FactoryGitWorkspace> {
    oid(baseRevision);
    const storage = await realpath(storageRoot);
    const root = await realpath(rootPath);
    ensure(within(storage, root) && relative(storage, root).split(sep).length === 1 &&
      /^factory-[a-zA-Z0-9]+$/.test(relative(storage, root)), "Invalid factory workspace root");
    const repository = join(root, "repository");
    const hooks = join(root, "hooks");
    for (const path of [repository, hooks, join(repository, ".git")]) {
      const info = await lstat(path);
      ensure(info.isDirectory() && !info.isSymbolicLink() && relative(path, await realpath(path)) === "", "Invalid factory repository storage");
    }
    const workspace = new FactoryGitWorkspace(root, repository, hooks, baseRevision);
    const actualRoot = await workspace.text(["rev-parse", "--show-toplevel"]);
    ensure(relative(repository, await realpath(actualRoot)) === "", "Factory repository root mismatch");
    const common = await workspace.text(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    ensure(relative(join(repository, ".git"), await realpath(common)) === "", "Factory Git directory mismatch");
    ensure(!(await workspace.text(["remote"])), "Factory repository has unexpected remotes");
    const result = await workspace.head();
    ensure(await workspace.text(["merge-base", baseRevision, result]) === baseRevision, "Factory result does not descend from base");
    return workspace;
  }

  resultRevision(): Promise<string> {
    return this.serial(() => this.head());
  }

  exportResultBundle(destination: string, expectedRevision: string): Promise<string> {
    return this.serial(async () => {
      oid(expectedRevision);
      ensure(isAbsolute(destination) && destination.toLowerCase().endsWith(".bundle"), "Select an absolute .bundle destination");
      const parent = await realpath(dirname(destination));
      const target = join(parent, safePath(relative(dirname(destination), destination)));
      ensure(!within(this.root, target), "Export destination must be outside factory storage");
      ensure(await this.head() === expectedRevision, "Factory result changed before export");
      const temporary = await mkdtemp(join(this.root, "export-"));
      const bundle = join(temporary, "result.bundle");
      try {
        await this.run(["bundle", "create", bundle, RESULT_REF]);
        await this.run(["bundle", "verify", bundle]);
        const heads = await this.text(["bundle", "list-heads", bundle]);
        ensure(heads === expectedRevision + " " + RESULT_REF && await this.head() === expectedRevision, "Bundle does not match the recorded result");
        await copyFile(bundle, target, constants.COPYFILE_EXCL);
        return expectedRevision;
      } finally {
        await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
      }
    });
  }

  createAttempt(taskId: string, attemptId: string, allowedPaths: readonly string[]): Promise<FactoryWorktree> {
    return this.serial(async () => {
      ensure(taskId.trim() && attemptId.trim(), "Missing task or attempt identity");
      ensure(![...this.attempts.values()].some(entry => entry.worktree.attemptId === attemptId), "Attempt already exists");
      const paths = scope(allowedPaths);
      const baseRevision = await this.head();
      const id = randomUUID();
      const path = join(this.root, "attempt-" + id);
      await this.run(["worktree", "add", "--detach", path, baseRevision]);
      const worktree = { id, path, baseRevision, taskId, attemptId };
      this.attempts.set(id, { worktree, allowedPaths: paths });
      return structuredClone(worktree);
    });
  }

  seal(worktreeId: string): Promise<FactoryCandidate> {
    return this.serial(async () => {
      const entry = this.attempts.get(worktreeId);
      ensure(entry && !entry.candidateId, "Unknown or already sealed attempt");
      const { worktree, allowedPaths } = entry;
      const head = await this.text(["rev-parse", "HEAD"], worktree.path);
      ensure(head === worktree.baseRevision, "Worker changed its base revision");
      await this.run(["add", "-A", "--", "."], worktree.path);
      const tree = oid(await this.text(["write-tree"], worktree.path));
      const changes = await this.changes(worktree.baseRevision, tree, allowedPaths);
      const revision = oid(await this.text(["commit-tree", tree, "-p", worktree.baseRevision, "-m", "Kripl Factory candidate"]));
      const id = randomUUID();
      await this.run(["update-ref", "refs/kripl/candidates/" + id, revision, "0".repeat(revision.length)]);
      const candidate = { id, taskId: worktree.taskId, attemptId: worktree.attemptId, baseRevision: worktree.baseRevision, revision, changes };
      entry.candidateId = id;
      this.candidates.set(id, candidate);
      this.candidateScopes.set(id, [...allowedPaths]);
      return structuredClone(candidate);
    });
  }

  candidateDiff(candidateId: string, filePath: string): Promise<string> {
    return this.serial(async () => {
      const candidate = this.candidate(candidateId);
      const path = safePath(filePath);
      ensure(candidate.changes.some(change => change.path === path), "File is not part of candidate");
      const output = await this.run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", candidate.baseRevision, candidate.revision, "--", path]);
      return output.toString("utf8");
    });
  }

  restoreCandidate(record: FactoryCandidateRecord): Promise<FactoryCandidate> {
    return this.serial(async () => {
      const baseRevision = await this.recordedBase(record.revision);
      const paths = scope(record.allowedPaths);
      const changes = await this.changes(baseRevision, record.revision, paths);
      const id = randomUUID();
      const candidate = { id, taskId: record.taskId, attemptId: record.attemptId, baseRevision, revision: record.revision, changes };
      this.candidates.set(id, candidate);
      this.candidateScopes.set(id, paths);
      return structuredClone(candidate);
    });
  }

  recordedChanges(candidate: FactoryCandidateRecord): Promise<FactoryChangedFile[]> {
    return this.serial(async () => {
      const base = await this.recordedBase(candidate.revision);
      const changes = await this.changes(base, candidate.revision, scope(candidate.allowedPaths));
      return changes.map(change => ({ ...change, taskId: candidate.taskId, attemptId: candidate.attemptId, workerId: candidate.workerId, revision: candidate.revision }));
    });
  }

  recordedDiff(candidate: FactoryCandidateRecord, filePath: string): Promise<string> {
    return this.serial(async () => {
      const path = safePath(filePath);
      const base = await this.recordedBase(candidate.revision);
      const changes = await this.changes(base, candidate.revision, scope(candidate.allowedPaths));
      ensure(changes.some(change => change.path === path), "File is not part of candidate");
      const output = await this.run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", base, candidate.revision, "--", path]);
      return output.toString("utf8");
    });
  }

  private async recordedBase(revision: string): Promise<string> {
    oid(revision);
    const refs = await this.text(["for-each-ref", "--points-at=" + revision, "--format=%(refname)", "refs/kripl/candidates/"]);
    ensure(refs.split(/\r?\n/).some(ref => ref.startsWith("refs/kripl/candidates/")), "Recorded candidate ref is missing");
    const parents = (await this.text(["rev-list", "--parents", "-n", "1", revision])).split(" ");
    ensure(parents.length === 2 && parents[0] === revision, "Invalid candidate commit ancestry");
    const base = oid(parents[1]!);
    ensure(await this.text(["merge-base", this.baseRevision, base]) === this.baseRevision, "Candidate base does not descend from factory base");
    return base;
  }

  prepareIntegration(candidateId: string, task: FactoryTaskState): Promise<FactoryIntegrationPreparation> {
    return this.serial(async () => {
      const candidate = this.candidate(candidateId);
      this.assertCandidate(task, candidate);
      const previousRevision = await this.head();
      ensure(previousRevision !== candidate.revision, "Candidate already integrated");
      const ancestor = await this.text(["merge-base", previousRevision, candidate.revision]);
      ensure(ancestor === candidate.baseRevision, "Candidate base is stale or already integrated");
      if (task.manualApproval || (task.semanticReview && previousRevision === candidate.baseRevision)) {
        ensure(previousRevision === candidate.baseRevision, "Manual approval requires the candidate to be based on the current result");
        const integration = { id: randomUUID(), candidateId, previousRevision, revision: candidate.revision };
        this.integrations.set(integration.id, integration);
        return { kind: "ready", integration: structuredClone(integration) };
      }
      let tree: string;
      try {
        tree = oid((await this.text(["merge-tree", "--write-tree", previousRevision, candidate.revision])).split(/\r?\n/)[0]!);
      } catch (error) {
        if (error instanceof GitError && error.code === 1) return { kind: "conflict" };
        throw error;
      }
      const allowedPaths = this.candidateScopes.get(candidateId);
      ensure(allowedPaths, "Candidate scope missing");
      await this.changes(previousRevision, tree, allowedPaths);
      const revision = oid(await this.text(["commit-tree", tree, "-p", previousRevision, "-p", candidate.revision, "-m", "Kripl Factory integration"]));
      const id = randomUUID();
      await this.run(["update-ref", "refs/kripl/integrations/" + id, revision, "0".repeat(revision.length)]);
      const integration = { id, candidateId, previousRevision, revision };
      this.integrations.set(id, integration);
      return { kind: "ready", integration: structuredClone(integration) };
    });
  }

  promoteIntegration(id: string, task: FactoryTaskState, gate: FactoryGateEvidence, judge: FactoryJudgeEvidence): Promise<string> {
    return this.serial(async () => {
      const integration = this.integrations.get(id);
      ensure(integration, "Unknown integration");
      this.assertCandidate(task, this.candidate(integration.candidateId));
      assertIntegrationEvidence(task, integration.revision, gate, judge);
      ensure(await this.head() === integration.previousRevision, "Integration head changed; prepare and verify again");
      await this.run(["update-ref", RESULT_REF, integration.revision, integration.previousRevision]);
      this.integrations.delete(id);
      return integration.revision;
    });
  }

  createInspection(revision: string): Promise<FactoryInspection> {
    return this.serial(async () => {
      oid(revision);
      ensure([...this.candidates.values()].some(c => c.revision === revision) ||
        [...this.integrations.values()].some(i => i.revision === revision) ||
        revision === await this.head(), "Unknown inspection revision");
      const id = randomUUID();
      const path = join(this.root, "inspection-" + id);
      await this.run(["worktree", "add", "--detach", path, revision]);
      const inspection = { id, path, revision };
      this.inspections.set(id, inspection);
      return structuredClone(inspection);
    });
  }

  assertInspectionClean(id: string): Promise<void> {
    return this.serial(async () => {
      const inspection = this.inspections.get(id);
      ensure(inspection, "Unknown inspection");
      ensure(await this.text(["rev-parse", "HEAD"], inspection.path) === inspection.revision, "Inspection revision changed");
      ensure(!(await this.run(["status", "--porcelain=v1", "-z", "--untracked-files=all"], inspection.path)).length, "Inspection worktree changed");
    });
  }

  removeInspection(id: string): Promise<void> {
    return this.serial(async () => {
      const inspection = this.inspections.get(id);
      ensure(inspection, "Unknown inspection");
      await this.run(["worktree", "remove", inspection.path]);
      this.inspections.delete(id);
    });
  }

  private assertCandidate(task: FactoryTaskState, candidate: FactoryCandidate): void {
    ensure(task.status === "verified" && task.definition.id === candidate.taskId &&
      task.attemptId === candidate.attemptId && task.candidateRevision === candidate.revision,
      "Candidate does not match verified task attempt");
    ensure(task.gate && task.judge, "Candidate evidence missing");
    assertIntegrationEvidence(task, candidate.revision, task.gate, task.judge);
  }

  private candidate(id: string): FactoryCandidate {
    const candidate = this.candidates.get(id);
    ensure(candidate, "Unknown candidate");
    return candidate;
  }

  private async changes(from: string, to: string, paths: readonly string[]): Promise<FactoryFileChange[]> {
    return parseChanges(await this.run(["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "-z", from, to, "--"]), paths);
  }

  private head(): Promise<string> {
    return this.text(["rev-parse", "--verify", RESULT_REF]).then(oid);
  }

  private run(args: string[], cwd = this.repository): Promise<Buffer> {
    return git(resolve(cwd), args, this.hooks);
  }

  private async text(args: string[], cwd = this.repository): Promise<string> {
    return (await this.run(args, cwd)).toString("utf8").trim();
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}
