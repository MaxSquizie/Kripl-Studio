import { execFile } from "node:child_process";
import { lstat, mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { isNormalizedRelativePath } from "./graph.ts";
import type { EvidenceRecord } from "./types.ts";

const execFileAsync = promisify(execFile);

const MINIMUM_GIT = { major: 2, minor: 38 } as const;
const MAX_GIT_BUFFER_BYTES = 32 * 1024 * 1024;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*#[0-9]+$/;
const REF_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const FORBIDDEN_MODES = new Set(["120000", "160000"]);
const SUBMODULE_INDEX_MODE = "160000";
const COMMIT_IDENTITY_ARGS = [
  "-c",
  "user.name=Kripl Factory",
  "-c",
  "user.email=factory@kripl.local"
] as const;

export class GitWorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitWorkspaceError";
  }
}

export class GitVersionError extends GitWorkspaceError {
  constructor(message: string) {
    super(message);
    this.name = "GitVersionError";
  }
}

export interface PrivateCloneRequest {
  sourcePath: string;
  privateRoot: string;
  resultRef: string;
}

export interface GitWorkspaceOptions {
  privateRoot: string;
  resultRef: string;
}

export interface AttemptWorkspace {
  taskId: string;
  attemptId: string;
  baseRevision: string;
  worktreePath: string;
}

export interface SealedCandidate {
  taskId: string;
  attemptId: string;
  revision: string;
  files: string[];
}

export type IntegrationPreparation =
  | { kind: "initial"; revision: string }
  | { kind: "merged"; head: string; revision: string }
  | { kind: "conflict"; head: string; conflicts: string[] };

interface GitExecError extends Error {
  code?: number | string;
  stdout?: string;
  stderr?: string;
}

function gitExecError(error: unknown): GitExecError {
  return error instanceof Error ? (error as GitExecError) : new GitWorkspaceError(String(error));
}

function gitErrorDetail(error: unknown): string {
  const failure = gitExecError(error);
  const stderr = typeof failure.stderr === "string" ? failure.stderr.trim() : "";
  return stderr.length > 0 ? stderr : failure.message;
}

function runGit(args: readonly string[], cwd: string, maxBuffer = 8 * 1024 * 1024): Promise<string> {
  return execFileAsync("git", [...args], {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
      LC_ALL: "C",
      TERM: "dumb"
    }
  }).then((result) => result.stdout);
}

async function assertSupportedGitVersion(): Promise<void> {
  let versionText: string;
  try {
    versionText = await execFileAsync("git", ["--version"], { windowsHide: true, encoding: "utf8" }).then(
      (result) => result.stdout
    );
  } catch {
    throw new GitVersionError("Git is not available on this system");
  }
  const match = /git version (\d+)\.(\d+)/.exec(versionText);
  if (match === null) {
    throw new GitVersionError(`unable to parse the Git version output "${versionText.trim()}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < MINIMUM_GIT.major || (major === MINIMUM_GIT.major && minor < MINIMUM_GIT.minor)) {
    throw new GitVersionError(
      `Git ${MINIMUM_GIT.major}.${MINIMUM_GIT.minor} or newer is required for factory workspaces; found ${major}.${minor}`
    );
  }
}

function validateRefName(ref: string, label: string): string {
  if (typeof ref !== "string" || !REF_NAME_PATTERN.test(ref) || ref.includes("..") || ref.endsWith("/")) {
    throw new GitWorkspaceError(`${label} must be a valid Git ref name`);
  }
  return ref;
}

function validateTaskId(taskId: string): string {
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
    throw new GitWorkspaceError(`invalid task id "${taskId}" for a factory workspace`);
  }
  return taskId;
}

function validateAttemptId(attemptId: string): string {
  if (typeof attemptId !== "string" || !ATTEMPT_ID_PATTERN.test(attemptId)) {
    throw new GitWorkspaceError(`invalid attempt id "${attemptId}" for a factory workspace`);
  }
  return attemptId;
}

function attemptSegment(attemptId: string): string {
  return attemptId.replace("#", "-");
}

function candidateRefName(attemptId: string): string {
  return `refs/factory/attempts/${attemptSegment(attemptId)}`;
}

function normalizeWriteScope(writeScope: readonly string[]): string[] {
  if (!Array.isArray(writeScope) || writeScope.length === 0) {
    throw new GitWorkspaceError("attempt sealing requires a non-empty write scope");
  }
  const scopes = writeScope.map((entry) => {
    const trimmed = entry.replace(/[\\/]+$/g, "");
    if (!isNormalizedRelativePath(trimmed)) {
      throw new GitWorkspaceError(`write scope path "${entry}" is not a normalized relative path`);
    }
    return trimmed.split(/[\\/]/).join("/");
  });
  if (new Set(scopes).size !== scopes.length) {
    throw new GitWorkspaceError("write scope must not contain duplicate paths");
  }
  return scopes;
}

function isWithinScope(path: string, scopes: readonly string[]): boolean {
  return scopes.some((scope) => path === scope || path.startsWith(scope + "/"));
}

function parseRawDiffEntries(output: string): { paths: string[]; modes: string[] } {
  const tokens = output.split("\0");
  const paths: string[] = [];
  const modes: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || !token.startsWith(":")) {
      continue;
    }
    const fields = token.split(/\s+/);
    modes.push((fields[0] ?? "").slice(1), fields[1] ?? "");
    const status = fields[4] ?? "";
    const path = tokens[index + 1];
    if (path !== undefined) {
      paths.push(path);
    }
    if (status.includes("R") || status.includes("C")) {
      index += 1;
      const sourcePath = tokens[index + 1];
      if (sourcePath !== undefined) {
        paths.push(sourcePath);
      }
    }
  }
  return { paths, modes };
}

function parseSubmodulePaths(output: string): string[] {
  const paths: string[] = [];
  for (const entry of output.split("\0")) {
    if (entry.length === 0) {
      continue;
    }
    const separator = entry.indexOf("\t");
    if (separator < 0) {
      continue;
    }
    const mode = entry.slice(0, separator).split(" ")[0] ?? "";
    if (mode === SUBMODULE_INDEX_MODE) {
      paths.push(entry.slice(separator + 1));
    }
  }
  return paths;
}

function parseNulList(output: string): string[] {
  return output.split("\0").filter((token) => token.length > 0);
}

async function verifyPrivateRepository(repositoryPath: string): Promise<void> {
  const repoInfo = await stat(repositoryPath).then(
    (info) => (info.isDirectory() ? info : null),
    () => null
  );
  if (repoInfo === null) {
    throw new GitWorkspaceError(`private repository "${repositoryPath}" does not exist`);
  }
  const gitInfo = await stat(join(repositoryPath, ".git")).then(
    (info) => info,
    () => null
  );
  if (gitInfo === null || !gitInfo.isDirectory()) {
    throw new GitWorkspaceError(`"${repositoryPath}" is not a standalone private repository`);
  }
  let remotes = "";
  try {
    remotes = (await runGit(["remote"], repositoryPath)).trim();
  } catch (error) {
    throw new GitWorkspaceError(`private repository "${repositoryPath}" is unreadable: ${gitErrorDetail(error)}`);
  }
  if (remotes.length > 0) {
    throw new GitWorkspaceError(`private repository "${repositoryPath}" must not keep any remote`);
  }
  const alternates = await stat(join(repositoryPath, ".git", "objects", "info", "alternates")).then(
    () => true,
    () => false
  );
  if (alternates) {
    throw new GitWorkspaceError(`private repository "${repositoryPath}" must not share objects via alternates`);
  }
}

export class GitWorkspaceHost {
  readonly repositoryPath: string;
  readonly resultRef: string;
  readonly sourceRevision: string | null;

  private readonly privateRoot: string;

  private constructor(
    privateRoot: string,
    repositoryPath: string,
    resultRef: string,
    sourceRevision: string | null
  ) {
    this.privateRoot = privateRoot;
    this.repositoryPath = repositoryPath;
    this.resultRef = resultRef;
    this.sourceRevision = sourceRevision;
  }

  private get worktreesPath(): string {
    return join(this.privateRoot, "worktrees");
  }

  private async run(args: readonly string[], cwd: string, maxBuffer?: number): Promise<string> {
    return runGit(args, cwd, maxBuffer);
  }

  private async revisionIn(cwd: string, revision: string): Promise<string> {
    try {
      const output = (await runGit(["rev-parse", "--verify", `${revision}^{commit}`], cwd)).trim();
      if (output.length === 0) {
        throw new GitWorkspaceError(`unknown revision "${revision}"`);
      }
      return output;
    } catch (error) {
      if (error instanceof GitWorkspaceError) {
        throw error;
      }
      throw new GitWorkspaceError(`unknown revision "${revision}"`);
    }
  }

  private async assertNoSymlinkComponents(worktreePath: string, relativePath: string): Promise<void> {
    let current = join(worktreePath, relativePath);
    while (true) {
      const info = await lstat(current).then(
        (value) => value,
        (error: unknown) => {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ENOENT") {
            return null;
          }
          throw error;
        }
      );
      if (info === null) {
        return;
      }
      if (info.isSymbolicLink()) {
        throw new GitWorkspaceError(
          `attempt mutates symlink component in "${relativePath}", which is rejected`
        );
      }
      if (current === worktreePath) {
        return;
      }
      const parent = dirname(current);
      if (parent === current) {
        return;
      }
      current = parent;
    }
  }

  static async create(request: PrivateCloneRequest): Promise<GitWorkspaceHost> {
    await assertSupportedGitVersion();
    if (!request || typeof request !== "object") {
      throw new GitWorkspaceError("clone request must be an object");
    }
    const sourcePath = resolve(request.sourcePath);
    const privateRoot = resolve(request.privateRoot);
    const resultRef = validateRefName(request.resultRef, "result ref");
    const repositoryPath = join(privateRoot, "repository");

    let insideTree = "";
    try {
      insideTree = (await runGit(["rev-parse", "--is-inside-work-tree"], sourcePath)).trim();
    } catch {
      throw new GitWorkspaceError(`source path "${sourcePath}" is not a Git repository`);
    }
    if (insideTree !== "true") {
      throw new GitWorkspaceError(`source path "${sourcePath}" is not a Git repository`);
    }

    let sourceRevision: string;
    try {
      sourceRevision = (await runGit(["rev-parse", "--verify", "HEAD"], sourcePath)).trim();
    } catch {
      throw new GitWorkspaceError(`source repository "${sourcePath}" has no committed state to clone`);
    }

    const existing = await stat(repositoryPath).then(
      () => true,
      () => false
    );
    if (existing) {
      throw new GitWorkspaceError(
        `private repository "${repositoryPath}" already exists; open it instead of cloning again`
      );
    }

    await mkdir(privateRoot, { recursive: true });
    await mkdir(join(privateRoot, "worktrees"), { recursive: true });
    try {
      await runGit(["clone", "--no-local", sourcePath, repositoryPath], privateRoot);
    } catch (error) {
      throw new GitWorkspaceError(`failed to clone the source repository: ${gitErrorDetail(error)}`);
    }
    try {
      await runGit(["remote", "remove", "origin"], repositoryPath);
    } catch {
      throw new GitWorkspaceError("failed to detach the private repository from its source remote");
    }

    const host = new GitWorkspaceHost(privateRoot, repositoryPath, resultRef, sourceRevision);
    await verifyPrivateRepository(repositoryPath);
    return host;
  }

  static async open(options: GitWorkspaceOptions): Promise<GitWorkspaceHost> {
    await assertSupportedGitVersion();
    if (!options || typeof options !== "object") {
      throw new GitWorkspaceError("workspace options must be an object");
    }
    const privateRoot = resolve(options.privateRoot);
    const resultRef = validateRefName(options.resultRef, "result ref");
    const repositoryPath = join(privateRoot, "repository");
    await verifyPrivateRepository(repositoryPath);
    return new GitWorkspaceHost(privateRoot, repositoryPath, resultRef, null);
  }

  async resultRevision(): Promise<string | null> {
    try {
      const revision = (
        await runGit(["rev-parse", "--verify", `${this.resultRef}^{commit}`], this.repositoryPath)
      ).trim();
      return revision.length > 0 ? revision : null;
    } catch {
      return null;
    }
  }

  async listCandidateRefs(): Promise<string[]> {
    let output = "";
    try {
      output = await runGit(["for-each-ref", "--format=%(refname)", "refs/factory/attempts"], this.repositoryPath);
    } catch {
      return [];
    }
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .sort();
  }

  async beginAttempt(taskId: string, attemptId: string): Promise<AttemptWorkspace> {
    validateTaskId(taskId);
    validateAttemptId(attemptId);
    const head = await this.resultRevision();
    const baseRevision = head ?? (await this.revisionIn(this.repositoryPath, "HEAD"));
    const worktreePath = join(this.worktreesPath, attemptSegment(attemptId));
    const exists = await stat(worktreePath).then(
      () => true,
      () => false
    );
    if (exists) {
      throw new GitWorkspaceError(
        `worktree "${worktreePath}" already exists; failed and unfinished attempt worktrees are retained`
      );
    }
    await mkdir(this.worktreesPath, { recursive: true });
    try {
      await this.run(["worktree", "add", "--detach", worktreePath, baseRevision], this.repositoryPath);
    } catch (error) {
      throw new GitWorkspaceError(`failed to create the attempt worktree: ${gitErrorDetail(error)}`);
    }
    return { taskId, attemptId, baseRevision, worktreePath };
  }

  async sealAttempt(attempt: AttemptWorkspace, writeScope: readonly string[]): Promise<SealedCandidate> {
    validateTaskId(attempt.taskId);
    validateAttemptId(attempt.attemptId);
    const scopes = normalizeWriteScope(writeScope);
    const worktreePath = resolve(attempt.worktreePath);
    const worktreeInfo = await stat(worktreePath).then(
      (info) => (info.isDirectory() ? info : null),
      () => null
    );
    if (worktreeInfo === null) {
      throw new GitWorkspaceError(`attempt worktree "${attempt.worktreePath}" does not exist`);
    }

    const head = (await runGit(["rev-parse", "--verify", "HEAD"], worktreePath)).trim();
    if (head !== attempt.baseRevision) {
      throw new GitWorkspaceError(
        `worker HEAD moved from "${attempt.baseRevision}" to "${head}" for attempt "${attempt.attemptId}"`
      );
    }

    const raw = parseRawDiffEntries(
      await runGit(["-c", "diff.ignoreSubmodules=none", "diff", "--raw", "-z", "HEAD"], worktreePath)
    );
    const untracked = parseNulList(
      await runGit(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath)
    );
    const submodulePaths = parseSubmodulePaths(await runGit(["ls-files", "-s", "-z"], worktreePath));

    for (const mode of raw.modes) {
      if (FORBIDDEN_MODES.has(mode)) {
        throw new GitWorkspaceError(
          `attempt "${attempt.attemptId}" introduces symlink or submodule mutations, which are rejected`
        );
      }
    }

    const changed = new Set<string>([...raw.paths, ...untracked]);
    if (changed.size === 0) {
      throw new GitWorkspaceError(`attempt "${attempt.attemptId}" produced no changes to seal`);
    }
    for (const path of changed) {
      if (submodulePaths.some((submodule) => path === submodule || path.startsWith(submodule + "/"))) {
        throw new GitWorkspaceError(
          `attempt "${attempt.attemptId}" mutates submodule content at "${path}", which is rejected`
        );
      }
      if (!isWithinScope(path, scopes)) {
        throw new GitWorkspaceError(
          `attempt "${attempt.attemptId}" edits "${path}" outside the task write scope`
        );
      }
      await this.assertNoSymlinkComponents(worktreePath, path);
    }

    const files = [...changed].sort();
    try {
      await runGit(["add", "-A"], worktreePath);
      await runGit(
        [
          ...COMMIT_IDENTITY_ARGS,
          "commit",
          "--no-verify",
          "--no-gpg-sign",
          "-m",
          `factory: seal attempt ${attempt.attemptId} of task ${attempt.taskId}`
        ],
        worktreePath
      );
    } catch (error) {
      throw new GitWorkspaceError(
        `failed to seal the candidate for "${attempt.attemptId}": ${gitErrorDetail(error)}`
      );
    }

    const revision = (await runGit(["rev-parse", "--verify", "HEAD"], worktreePath)).trim();
    try {
      await this.run(["update-ref", candidateRefName(attempt.attemptId), revision], this.repositoryPath);
    } catch (error) {
      throw new GitWorkspaceError(`failed to record the candidate ref: ${gitErrorDetail(error)}`);
    }
    return { taskId: attempt.taskId, attemptId: attempt.attemptId, revision, files };
  }

  async candidateDiff(revision: string, filePath: string): Promise<string> {
    if (!isNormalizedRelativePath(filePath)) {
      throw new GitWorkspaceError(`candidate diff path "${filePath}" is not a normalized relative path`);
    }
    const commit = await this.revisionIn(this.repositoryPath, revision);
    const parent = await runGit(["rev-parse", "--verify", `${commit}^`], this.repositoryPath).then(
      (output) => output.trim(),
      () => ""
    );
    if (parent.length > 0) {
      return this.run(
        ["diff", "--no-color", "--no-ext-diff", "--unified=3", parent, commit, "--", filePath],
        this.repositoryPath,
        MAX_GIT_BUFFER_BYTES
      );
    }
    return this.run(
      ["show", "--format=", "--no-color", "--no-ext-diff", commit, "--", filePath],
      this.repositoryPath,
      MAX_GIT_BUFFER_BYTES
    );
  }

  async prepareIntegration(candidateRevision: string): Promise<IntegrationPreparation> {
    const candidate = await this.revisionIn(this.repositoryPath, candidateRevision);
    const head = await this.resultRevision();
    if (head === null) {
      return { kind: "initial", revision: candidate };
    }
    let output: string;
    try {
      output = await this.run(["merge-tree", "--write-tree", "--name-only", head, candidate], this.repositoryPath);
    } catch (error) {
      const failure = gitExecError(error);
      if (failure.code === 1) {
        const text = typeof failure.stdout === "string" && failure.stdout.length > 0 ? failure.stdout : failure.message;
        const lines = text
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        return { kind: "conflict", head, conflicts: lines.slice(1) };
      }
      throw new GitWorkspaceError(`merge-tree integration preview failed: ${gitErrorDetail(error)}`);
    }
    const tree = output.trim().split("\n")[0];
    if (tree === undefined || tree.length === 0) {
      throw new GitWorkspaceError("merge-tree produced no candidate tree");
    }
    try {
      const merged = (
        await this.run(
          [
            ...COMMIT_IDENTITY_ARGS,
            "commit-tree",
            tree,
            "-p",
            head,
            "-p",
            candidate,
            "-m",
            `factory: integrate candidate ${candidate}`
          ],
          this.repositoryPath
        )
      ).trim();
      return { kind: "merged", head, revision: merged };
    } catch (error) {
      throw new GitWorkspaceError(`failed to create the integrated candidate revision: ${gitErrorDetail(error)}`);
    }
  }

  async promote(
    revision: string,
    expectedPreviousRevision: string | null,
    evidence: readonly EvidenceRecord[] = []
  ): Promise<string> {
    const target = await this.revisionIn(this.repositoryPath, revision);
    for (const record of evidence) {
      if (record.outcome !== "passed") {
        throw new GitWorkspaceError(
          `promotion requires passed evidence; check "${record.checkId}" is "${record.outcome}"`
        );
      }
      if (record.revision !== target) {
        throw new GitWorkspaceError(
          `evidence for check "${record.checkId}" is bound to "${record.revision}", not the promoted revision "${target}"`
        );
      }
    }
    const previous = expectedPreviousRevision === null ? null : await this.revisionIn(this.repositoryPath, expectedPreviousRevision);
    const oldRevision = previous === null ? "0".repeat(target.length) : previous;
    try {
      await this.run(["update-ref", this.resultRef, target, oldRevision], this.repositoryPath);
    } catch (error) {
      throw new GitWorkspaceError(`promotion of "${target}" failed: ${gitErrorDetail(error)}`);
    }
    return target;
  }
}