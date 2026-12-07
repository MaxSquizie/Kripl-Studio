import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { GitWorkspaceHost } from "@kripl/factory-runtime";
import type { DurableIntegrationIntent, FactorySqliteStore, TokenReservationRecord } from "@kripl/factory-runtime";
import {
  FactoryExecutionController,
  FactoryExecutionControlError
} from "./execution-control.js";
import type { FactoryExecutionTerminationPort } from "./execution-control.js";

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  LC_ALL: "C",
  TERM: "dumb"
};
const GIT_TIMEOUT_MS = 120_000;

export class FactoryStartupRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryStartupRecoveryError";
  }
}

export interface FactoryStartupRecoveryOptions {
  store: FactorySqliteStore;
  termination: FactoryExecutionTerminationPort;
  terminationTimeoutMs?: number;
}

export interface FactoryTerminationConfirmation {
  confirmed: boolean;
  failure: string | null;
}

export interface FactoryWorktreeInspection {
  attemptId: string | null;
  taskId: string | null;
  worktreePath: string;
  registered: boolean;
  present: boolean;
}

export interface FactoryIntentReconciliation {
  taskId: string;
  attemptId: string;
  outcome: "integrated" | "held" | "unresolved";
  observedRevision: string | null;
  failure: string | null;
}

export interface FactoryInterruptedRunReport {
  runId: string;
  name: string;
  interrupted: boolean;
  uncertainReservations: TokenReservationRecord[];
}

export interface FactoryRecoveryScan {
  interruptedRuns: FactoryInterruptedRunReport[];
}

export interface FactoryRunRecoveryResult {
  runId: string;
  interrupted: boolean;
  termination: FactoryTerminationConfirmation;
  worktrees: FactoryWorktreeInspection[];
  intents: FactoryIntentReconciliation[];
  uncertainReservations: TokenReservationRecord[];
  complete: boolean;
  blockers: string[];
  interruptedFlagCleared: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizePathKey(path: string): string {
  const normalized = resolve(path).replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function attemptWorktreeSegment(attemptId: string): string {
  return attemptId.replace("#", "-");
}

function runGitText(args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      [...args],
      { cwd, windowsHide: true, encoding: "utf8", env: GIT_ENV, timeout: GIT_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolvePromise(stdout);
      }
    );
  });
}

function parseRegisteredWorktrees(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const path = line.slice("worktree ".length).trim();
      if (path.length > 0) {
        paths.push(path);
      }
    }
  }
  return paths;
}

async function directoryExists(path: string): Promise<boolean> {
  const info = await stat(path).then(
    (value) => value,
    () => null
  );
  return info !== null && info.isDirectory();
}

export class FactoryStartupRecovery {
  private readonly store: FactorySqliteStore;
  private readonly termination: FactoryExecutionTerminationPort;
  private readonly terminationTimeoutMs: number | undefined;

  constructor(options: FactoryStartupRecoveryOptions) {
    if (!options || typeof options !== "object") {
      throw new FactoryStartupRecoveryError("startup recovery options must be an object");
    }
    const store = options.store;
    if (!store || typeof store.listRuns !== "function") {
      throw new FactoryStartupRecoveryError("startup recovery requires a factory store");
    }
    const termination = options.termination;
    if (!termination || typeof termination.terminate !== "function") {
      throw new FactoryStartupRecoveryError(
        "startup recovery requires a termination port backed by the worker supervision API"
      );
    }
    if (
      options.terminationTimeoutMs !== undefined &&
      (!Number.isFinite(options.terminationTimeoutMs) || options.terminationTimeoutMs <= 0)
    ) {
      throw new FactoryStartupRecoveryError("terminationTimeoutMs must be a positive number");
    }
    this.store = store;
    this.termination = termination;
    this.terminationTimeoutMs = options.terminationTimeoutMs;
  }

  async scan(): Promise<FactoryRecoveryScan> {
    const interruptedRuns: FactoryInterruptedRunReport[] = [];
    for (const entry of this.store.listRuns()) {
      if (!entry.interrupted) {
        continue;
      }
      interruptedRuns.push({
        runId: entry.id,
        name: entry.name,
        interrupted: true,
        uncertainReservations: this.store.listReservations(entry.id).filter(
          (reservation) => reservation.status === "uncertain"
        )
      });
    }
    return { interruptedRuns };
  }

  async recoverRun(runId: unknown): Promise<FactoryRunRecoveryResult> {
    if (typeof runId !== "string" || runId.trim().length === 0) {
      throw new FactoryStartupRecoveryError("runId must be a non-empty string");
    }
    const entry = this.store.listRuns().find((candidate) => candidate.id === runId);
    if (entry === undefined) {
      throw new FactoryStartupRecoveryError(`unknown run "${runId}"`);
    }
    const binding = this.store.getRunBinding(runId);
    const blockers: string[] = [];

    const termination = await this.confirmTermination(runId);
    if (!termination.confirmed) {
      blockers.push(
        `prior worker termination is unconfirmed: ${termination.failure ?? "unknown failure"}`
      );
    }

    const uncertainReservations = this.store.listReservations(runId).filter(
      (reservation) => reservation.status === "uncertain"
    );
    if (uncertainReservations.length > 0) {
      blockers.push(
        `${String(uncertainReservations.length)} uncertain reservation(s) require authoritative usage or explicit owner reconciliation`
      );
    }

    let worktrees: FactoryWorktreeInspection[] = [];
    let intents: FactoryIntentReconciliation[] = [];
    try {
      const workspace = await GitWorkspaceHost.open({
        privateRoot: binding.workspaceRoot,
        resultRef: binding.resultRef
      });
      worktrees = await this.inspectWorktrees(runId, workspace, binding.workspaceRoot);
      intents = await this.reconcileIntents(runId, workspace);
      for (const intent of intents) {
        if (intent.outcome !== "unresolved") {
          continue;
        }
        blockers.push(
          `integration intent for task "${intent.taskId}" is unreconciled: ${intent.failure ?? "no observed result revision"}`
        );
      }
    } catch (error) {
      blockers.push(`workspace inspection failed: ${errorMessage(error)}`);
    }

    const complete = blockers.length === 0;
    let interruptedFlagCleared = false;
    if (complete && entry.interrupted) {
      this.store.clearRunInterrupted(runId);
      interruptedFlagCleared = true;
    }

    return {
      runId,
      interrupted: entry.interrupted,
      termination,
      worktrees,
      intents,
      uncertainReservations,
      complete,
      blockers,
      interruptedFlagCleared
    };
  }

  private async confirmTermination(runId: string): Promise<FactoryTerminationConfirmation> {
    const controller = new FactoryExecutionController({
      termination: this.termination,
      ...(this.terminationTimeoutMs !== undefined
        ? { terminationTimeoutMs: this.terminationTimeoutMs }
        : {})
    });
    try {
      const ref = controller.startExecution(runId);
      const snapshot = await controller.requestControl(ref, "cancel");
      if (snapshot.quarantined) {
        return { confirmed: false, failure: snapshot.terminationFailure };
      }
      return { confirmed: true, failure: null };
    } catch (error) {
      if (error instanceof FactoryExecutionControlError) {
        return { confirmed: false, failure: error.message };
      }
      return { confirmed: false, failure: errorMessage(error) };
    }
  }

  private async inspectWorktrees(
    runId: string,
    workspace: GitWorkspaceHost,
    workspaceRoot: string
  ): Promise<FactoryWorktreeInspection[]> {
    const registered = new Set(
      parseRegisteredWorktrees(
        await runGitText(["worktree", "list", "--porcelain"], workspace.repositoryPath)
      ).map(normalizePathKey)
    );
    const inspections: FactoryWorktreeInspection[] = [];
    const covered = new Set<string>();
    for (const reservation of this.store.listReservations(runId)) {
      const worktreePath = join(
        workspaceRoot,
        "worktrees",
        attemptWorktreeSegment(reservation.attemptId)
      );
      const key = normalizePathKey(worktreePath);
      covered.add(key);
      inspections.push({
        attemptId: reservation.attemptId,
        taskId: reservation.taskId,
        worktreePath,
        registered: registered.has(key),
        present: await directoryExists(worktreePath)
      });
    }
    for (const path of registered) {
      if (covered.has(path)) {
        continue;
      }
      inspections.push({
        attemptId: null,
        taskId: null,
        worktreePath: path,
        registered: true,
        present: await directoryExists(path)
      });
    }
    return inspections;
  }

  private async reconcileIntents(
    runId: string,
    workspace: GitWorkspaceHost
  ): Promise<FactoryIntentReconciliation[]> {
    const pending = this.store.listPendingIntents(runId);
    const results: FactoryIntentReconciliation[] = [];
    for (const intent of pending) {
      results.push(await this.reconcileIntent(runId, intent, workspace));
    }
    return results;
  }

  private async reconcileIntent(
    runId: string,
    intent: DurableIntegrationIntent,
    workspace: GitWorkspaceHost
  ): Promise<FactoryIntentReconciliation> {
    let observedRevision: string | null = null;
    try {
      observedRevision = await workspace.resultRevision();
    } catch (error) {
      return {
        taskId: intent.taskId,
        attemptId: intent.attemptId,
        outcome: "unresolved",
        observedRevision: null,
        failure: `the observed result ref could not be read: ${errorMessage(error)}`
      };
    }
    if (observedRevision === null) {
      return {
        taskId: intent.taskId,
        attemptId: intent.attemptId,
        outcome: "unresolved",
        observedRevision: null,
        failure: "the run has no observed result revision to reconcile against"
      };
    }
    try {
      this.store.observeIntegrationRef(runId, intent.taskId, observedRevision);
      const outcome = this.store.reconcileIntegration(runId, intent.taskId);
      return {
        taskId: intent.taskId,
        attemptId: intent.attemptId,
        outcome,
        observedRevision,
        failure: null
      };
    } catch (error) {
      return {
        taskId: intent.taskId,
        attemptId: intent.attemptId,
        outcome: "unresolved",
        observedRevision,
        failure: errorMessage(error)
      };
    }
  }
}