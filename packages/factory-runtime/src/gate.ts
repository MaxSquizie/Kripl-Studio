import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import type { EvidenceRecord } from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120000;
const GIT_BUFFER_BYTES = 8 * 1024 * 1024;
const GIT_STATUS_ARGS = ["status", "--porcelain", "--untracked-files=all"] as const;

const MINIMAL_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "CommonProgramFiles",
  "LANG",
  "LC_ALL"
] as const;

export class GateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateError";
  }
}

export interface ApprovedCommandRegistration {
  id: string;
  description: string;
  argv: readonly string[];
  timeoutMs?: number | undefined;
}

export interface ApprovedCommand {
  id: string;
  description: string;
  executable: string;
  args: readonly string[];
  timeoutMs: number | undefined;
}

export interface GateRequest {
  taskId: string;
  attemptId: string;
  checkId: string;
  revision: string;
}

export interface GateResult extends EvidenceRecord {
  detail: string;
}

export interface GateRunnerOptions {
  repositoryPath: string;
  inspectionRoot: string;
  maxOutputBytes?: number | undefined;
  defaultTimeoutMs?: number | undefined;
}

interface ExecFailure extends Error {
  code?: string | number;
  killed?: boolean;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
}

function asExecFailure(error: unknown): ExecFailure {
  return error instanceof Error ? (error as ExecFailure) : new GateError(String(error));
}

function minimalEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function validateRegistration(registration: ApprovedCommandRegistration): ApprovedCommand {
  if (!registration || typeof registration !== "object") {
    throw new GateError("an approved command registration must be an object");
  }
  const { id, description, argv, timeoutMs } = registration;
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new GateError("an approved command requires a non-empty check id");
  }
  if (typeof description !== "string") {
    throw new GateError(`approved command "${id}" requires a description`);
  }
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new GateError(`approved command "${id}" requires a non-empty argv array`);
  }
  for (const argument of argv) {
    if (typeof argument !== "string" || argument.length === 0) {
      throw new GateError(`approved command "${id}" contains an invalid argv entry`);
    }
  }
  const executable = argv[0] as string;
  if (!isAbsolute(executable)) {
    throw new GateError(
      `approved command "${id}" must start with an absolute executable path; relative paths and shell shortcuts are never executed`
    );
  }
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new GateError(`approved command "${id}" requires a positive finite timeoutMs`);
  }
  return {
    id,
    description,
    executable,
    args: argv.slice(1),
    timeoutMs
  };
}

function runGitIn(args: readonly string[], cwd: string): Promise<string> {
  return execFileAsync("git", [...args], {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: GIT_BUFFER_BYTES,
    env: minimalEnvironment()
  }).then((result) => result.stdout);
}

export class GateRunner {
  private readonly commands = new Map<string, ApprovedCommand>();
  private readonly repositoryPath: string;
  private readonly inspectionRoot: string;
  private readonly maxOutputBytes: number;
  private readonly defaultTimeoutMs: number;

  private constructor(
    repositoryPath: string,
    inspectionRoot: string,
    maxOutputBytes: number,
    defaultTimeoutMs: number
  ) {
    this.repositoryPath = repositoryPath;
    this.inspectionRoot = inspectionRoot;
    this.maxOutputBytes = maxOutputBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  static async create(options: GateRunnerOptions): Promise<GateRunner> {
    if (!options || typeof options !== "object") {
      throw new GateError("gate options must be an object");
    }
    const repositoryPath = options.repositoryPath;
    const inspectionRoot = options.inspectionRoot;
    if (typeof repositoryPath !== "string" || repositoryPath.length === 0) {
      throw new GateError("the gate requires a repository path");
    }
    if (typeof inspectionRoot !== "string" || inspectionRoot.length === 0) {
      throw new GateError("the gate requires an inspection root");
    }
    const repoInfo = await stat(repositoryPath).then(
      (info) => (info.isDirectory() ? info : null),
      () => null
    );
    if (repoInfo === null) {
      throw new GateError(`factory repository "${repositoryPath}" does not exist`);
    }
    const gitInfo = await stat(join(repositoryPath, ".git")).then(
      (info) => info,
      () => null
    );
    if (gitInfo === null) {
      throw new GateError(`"${repositoryPath}" is not a Git repository`);
    }
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    if (!Number.isFinite(maxOutputBytes) || maxOutputBytes <= 0) {
      throw new GateError("maxOutputBytes must be a positive finite number");
    }
    const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
      throw new GateError("defaultTimeoutMs must be a positive finite number");
    }
    await mkdir(inspectionRoot, { recursive: true });
    return new GateRunner(repositoryPath, inspectionRoot, maxOutputBytes, defaultTimeoutMs);
  }

  registerCommand(registration: ApprovedCommandRegistration): void {
    const command = validateRegistration(registration);
    if (this.commands.has(command.id)) {
      throw new GateError(`check id "${command.id}" is already registered and the approved registry is immutable`);
    }
    this.commands.set(command.id, command);
  }

  registeredCheckIds(): string[] {
    return [...this.commands.keys()].sort();
  }

  async run(request: GateRequest): Promise<GateResult> {
    if (!request || typeof request !== "object") {
      throw new GateError("a gate request must be an object");
    }
    const { taskId, attemptId, checkId, revision } = request;
    for (const [label, value] of [
      ["taskId", taskId],
      ["attemptId", attemptId],
      ["revision", revision]
    ] as const) {
      if (typeof value !== "string" || value.length === 0) {
        throw new GateError(`the gate request requires a non-empty ${label}`);
      }
    }
    if (typeof checkId !== "string" || checkId.length === 0) {
      return this.unavailable(taskId, attemptId, checkId, revision, "the check id is missing or malformed");
    }
    const command = this.commands.get(checkId);
    if (command === undefined) {
      return this.unavailable(
        taskId,
        attemptId,
        checkId,
        revision,
        "unknown check id; model-supplied commands and manual criteria are never executed"
      );
    }
    let resolvedRevision: string;
    try {
      resolvedRevision = (await runGitIn(["rev-parse", "--verify", `${revision}^{commit}`], this.repositoryPath)).trim();
    } catch {
      return this.unavailable(taskId, attemptId, checkId, revision, `unknown revision "${revision}" in the factory repository`);
    }

    const inspectionPath = join(this.inspectionRoot, `inspect-${randomUUID()}`);
    try {
      await runGitIn(["worktree", "add", "--detach", inspectionPath, resolvedRevision], this.repositoryPath);
    } catch (error) {
      return this.unavailable(
        taskId,
        attemptId,
        checkId,
        revision,
        `failed to create the inspection checkout: ${asExecFailure(error).message}`
      );
    }

    try {
      const timeoutMs = command.timeoutMs ?? this.defaultTimeoutMs;
      try {
        await execFileAsync(command.executable, [...command.args], {
          cwd: inspectionPath,
          windowsHide: true,
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: this.maxOutputBytes,
          env: minimalEnvironment()
        });
      } catch (error) {
        const failure = asExecFailure(error);
        if (typeof failure.code === "number" && failure.code !== 0) {
          return {
            taskId,
            attemptId,
            checkId,
            revision: resolvedRevision,
            outcome: "failed",
            detail: `the check exited with code ${failure.code}`
          };
        }
        const message = failure.message ?? "";
        if (message.includes("maxBuffer") || (failure.stdout?.length ?? 0) >= this.maxOutputBytes) {
          return this.unavailable(taskId, attemptId, checkId, revision, "the check output exceeded the bounded buffer");
        }
        if (failure.code === "ENOENT") {
          return this.unavailable(taskId, attemptId, checkId, revision, `the executable "${command.executable}" is not available`);
        }
        if (failure.killed === true || typeof failure.signal === "string") {
          return this.unavailable(taskId, attemptId, checkId, revision, `the check timed out after ${timeoutMs} ms`);
        }
        return this.unavailable(taskId, attemptId, checkId, revision, `the check could not be started: ${message}`);
      }

      const dirty = await this.inspectionIsDirty(inspectionPath);
      if (dirty) {
        return this.unavailable(
          taskId,
          attemptId,
          checkId,
          revision,
          "the inspection checkout was mutated by the check, so the evidence cannot be trusted"
        );
      }
      return {
        taskId,
        attemptId,
        checkId,
        revision: resolvedRevision,
        outcome: "passed",
        detail: "the approved command exited zero on a clean inspection checkout"
      };
    } finally {
      await this.disposeInspection(inspectionPath);
    }
  }

  async runAll(requests: readonly GateRequest[]): Promise<GateResult[]> {
    if (!Array.isArray(requests)) {
      throw new GateError("gate requests must be an array");
    }
    const seen = new Set<string>();
    const unique: GateRequest[] = [];
    for (const request of requests) {
      if (!request || typeof request !== "object") {
        throw new GateError("a gate request must be an object");
      }
      const key = typeof request.checkId === "string" ? request.checkId : `__invalid_${unique.length}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      unique.push(request);
    }
    const results: GateResult[] = [];
    for (const request of unique) {
      results.push(await this.run(request));
    }
    return results;
  }

  private async inspectionIsDirty(inspectionPath: string): Promise<boolean> {
    try {
      const output = (await runGitIn(GIT_STATUS_ARGS, inspectionPath)).trim();
      return output.length > 0;
    } catch {
      return true;
    }
  }

  private async disposeInspection(inspectionPath: string): Promise<void> {
    try {
      await runGitIn(["worktree", "remove", "--force", inspectionPath], this.repositoryPath);
    } catch {
      await rm(inspectionPath, { recursive: true, force: true }).catch(() => undefined);
      await runGitIn(["worktree", "prune"], this.repositoryPath).catch(() => undefined);
    }
  }

  private unavailable(
    taskId: string,
    attemptId: string,
    checkId: string,
    revision: string,
    detail: string
  ): GateResult {
    return { taskId, attemptId, checkId, revision, outcome: "unavailable", detail };
  }
}