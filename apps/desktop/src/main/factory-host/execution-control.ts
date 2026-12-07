import { randomUUID } from "node:crypto";

import { UnconfirmedTerminationError } from "@kripl/pi-adapter";

export const FACTORY_EXECUTION_CONTROLS = ["pause", "stop", "cancel"] as const;

export type FactoryExecutionControlRequest = (typeof FACTORY_EXECUTION_CONTROLS)[number];

export type FactoryExecutionControlState = "running" | "paused" | "stopped";

export class FactoryExecutionControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryExecutionControlError";
  }
}

export class FactoryUnconfirmedTerminationError extends Error {
  readonly runId: string;
  readonly executionId: string;

  constructor(runId: string, executionId: string, reason: string) {
    super(
      `factory termination for run "${runId}" execution "${executionId}" is unconfirmed: ${reason}`
    );
    this.name = "FactoryUnconfirmedTerminationError";
    this.runId = runId;
    this.executionId = executionId;
  }
}

export interface FactoryExecutionControlRef {
  runId: string;
  executionId: string;
}

export interface FactoryExecutionTerminationPort {
  terminate(target: FactoryExecutionControlRef): Promise<void>;
}

export interface FactoryExecutionControllerOptions {
  termination: FactoryExecutionTerminationPort;
  terminationTimeoutMs?: number;
}

export interface FactoryExecutionSnapshot {
  runId: string;
  executionId: string;
  state: FactoryExecutionControlState;
  activeAttempts: number;
  pendingControl: FactoryExecutionControlRequest | null;
  lockRetained: boolean;
  quarantined: boolean;
  terminationFailure: string | null;
}

const DEFAULT_TERMINATION_TIMEOUT_MS = 30_000;

interface ExecutionRecord {
  runId: string;
  executionId: string;
  state: FactoryExecutionControlState;
  activeAttempts: number;
  pendingControl: FactoryExecutionControlRequest | null;
  lockRetained: boolean;
  quarantined: boolean;
  terminationFailure: string | null;
}

function assertRunId(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FactoryExecutionControlError("runId must be a non-empty string");
  }
  return value;
}

function assertControl(value: unknown): FactoryExecutionControlRequest {
  if (
    typeof value !== "string" ||
    !(FACTORY_EXECUTION_CONTROLS as readonly string[]).includes(value)
  ) {
    throw new FactoryExecutionControlError(`unknown execution control request "${String(value)}"`);
  }
  return value as FactoryExecutionControlRequest;
}

function withTerminationTimeout(
  promise: Promise<void>,
  timeoutMs: number
): Promise<"confirmed" | "timeout"> {
  return new Promise<"confirmed" | "timeout">((resolve, reject) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref();
    promise.then(
      () => {
        clearTimeout(timer);
        resolve("confirmed");
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

export class FactoryExecutionController {
  private readonly termination: FactoryExecutionTerminationPort;
  private readonly terminationTimeoutMs: number;
  private readonly executions = new Map<string, ExecutionRecord>();
  private readonly controlChains = new Map<string, Promise<unknown>>();

  constructor(options: FactoryExecutionControllerOptions) {
    if (!options || typeof options !== "object") {
      throw new FactoryExecutionControlError(
        "factory execution controller options must be an object"
      );
    }
    const termination = options.termination;
    if (!termination || typeof termination.terminate !== "function") {
      throw new FactoryExecutionControlError(
        "factory execution controller requires a termination port with a terminate() API"
      );
    }
    const timeoutMs = options.terminationTimeoutMs ?? DEFAULT_TERMINATION_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new FactoryExecutionControlError("terminationTimeoutMs must be a positive number");
    }
    this.termination = termination;
    this.terminationTimeoutMs = timeoutMs;
  }

  isQuarantined(runIdInput: unknown): boolean {
    return this.executions.get(assertRunId(runIdInput))?.quarantined === true;
  }

  snapshot(ref: FactoryExecutionControlRef): FactoryExecutionSnapshot {
    return this.toSnapshot(this.requireRecord(ref));
  }

  startExecution(runIdInput: unknown): FactoryExecutionControlRef {
    const runId = assertRunId(runIdInput);
    const existing = this.executions.get(runId);
    if (existing !== undefined) {
      if (existing.quarantined) {
        throw new FactoryExecutionControlError(
          `run "${runId}" is quarantined after an unconfirmed termination and requires explicit host recovery`
        );
      }
      if (existing.lockRetained) {
        throw new FactoryExecutionControlError(
          `the execution lock of run "${runId}" is retained; end the active execution before starting a new one`
        );
      }
      if (existing.state !== "stopped") {
        throw new FactoryExecutionControlError(
          `execution "${existing.executionId}" of run "${runId}" is still active`
        );
      }
    }
    const executionId = randomUUID();
    this.executions.set(runId, {
      runId,
      executionId,
      state: "running",
      activeAttempts: 0,
      pendingControl: null,
      lockRetained: true,
      quarantined: false,
      terminationFailure: null
    });
    return { runId, executionId };
  }

  beginAttempt(ref: FactoryExecutionControlRef): void {
    const record = this.requireDispatchable(ref);
    record.activeAttempts += 1;
  }

  async endAttempt(ref: FactoryExecutionControlRef): Promise<void> {
    const record = this.requireRecord(ref);
    if (record.activeAttempts > 0) {
      record.activeAttempts -= 1;
    }
    if (record.quarantined || record.state === "stopped") return;
    if (record.activeAttempts > 0 || record.pendingControl === null) return;
    await this.applyPendingControl(record);
  }

  async requestControl(
    ref: FactoryExecutionControlRef,
    request: string
  ): Promise<FactoryExecutionSnapshot> {
    const runId = assertRunId(ref?.runId);
    const control = assertControl(request);
    const previous = this.controlChains.get(runId) ?? Promise.resolve();
    const run = previous.then(async (): Promise<FactoryExecutionSnapshot> => {
      const record = this.requireControlTarget(ref);
      if (control === "cancel") {
        return this.cancelExecution(record);
      }
      return this.applyControlAtBoundary(record, control);
    });
    const guarded = run.catch(() => undefined);
    this.controlChains.set(runId, guarded);
    try {
      return await run;
    } finally {
      if (this.controlChains.get(runId) === guarded) {
        this.controlChains.delete(runId);
      }
    }
  }

  private requireRecord(ref: FactoryExecutionControlRef): ExecutionRecord {
    if (!ref || typeof ref !== "object") {
      throw new FactoryExecutionControlError("an execution reference object is required");
    }
    const runId = assertRunId(ref.runId);
    const record = this.executions.get(runId);
    if (record === undefined) {
      throw new FactoryExecutionControlError(
        `no factory execution is registered for run "${runId}"`
      );
    }
    if (typeof ref.executionId !== "string" || ref.executionId.length === 0) {
      throw new FactoryExecutionControlError("executionId must be a non-empty string");
    }
    if (record.executionId !== ref.executionId) {
      throw new FactoryExecutionControlError(
        `execution "${ref.executionId}" does not match the active execution "${record.executionId}" of run "${runId}"`
      );
    }
    return record;
  }

  private requireDispatchable(ref: FactoryExecutionControlRef): ExecutionRecord {
    const record = this.requireRecord(ref);
    if (record.quarantined) {
      throw new FactoryExecutionControlError(
        `execution "${record.executionId}" is quarantined after an unconfirmed termination and requires explicit host recovery`
      );
    }
    if (record.state !== "running") {
      throw new FactoryExecutionControlError(
        `execution "${record.executionId}" is "${record.state}"; dispatch is not allowed`
      );
    }
    return record;
  }

  private requireControlTarget(ref: FactoryExecutionControlRef): ExecutionRecord {
    const record = this.requireRecord(ref);
    if (record.quarantined) {
      throw new FactoryExecutionControlError(
        `execution "${record.executionId}" is quarantined after an unconfirmed termination and requires explicit host recovery`
      );
    }
    if (record.state === "stopped") {
      throw new FactoryExecutionControlError(
        `execution "${record.executionId}" has already stopped`
      );
    }
    return record;
  }

  private async applyControlAtBoundary(
    record: ExecutionRecord,
    control: "pause" | "stop"
  ): Promise<FactoryExecutionSnapshot> {
    if (control === "pause" && record.state === "paused") {
      throw new FactoryExecutionControlError(
        `execution "${record.executionId}" is already paused`
      );
    }
    if (record.activeAttempts > 0) {
      record.pendingControl = control;
      return this.toSnapshot(record);
    }
    const confirmed = await this.confirmTermination(record);
    if (!confirmed) {
      throw new FactoryUnconfirmedTerminationError(
        record.runId,
        record.executionId,
        record.terminationFailure ?? "the termination could not be confirmed"
      );
    }
    record.pendingControl = null;
    if (control === "pause") {
      record.state = "paused";
    } else {
      record.state = "stopped";
      record.lockRetained = false;
    }
    return this.toSnapshot(record);
  }

  private async applyPendingControl(record: ExecutionRecord): Promise<void> {
    const pending = record.pendingControl;
    if (pending === null || pending === "cancel") return;
    const confirmed = await this.confirmTermination(record);
    if (!confirmed) {
      throw new FactoryUnconfirmedTerminationError(
        record.runId,
        record.executionId,
        record.terminationFailure ?? "the termination could not be confirmed"
      );
    }
    record.pendingControl = null;
    if (pending === "pause") {
      record.state = "paused";
    } else {
      record.state = "stopped";
      record.lockRetained = false;
    }
  }

  private async cancelExecution(record: ExecutionRecord): Promise<FactoryExecutionSnapshot> {
    const confirmed = await this.confirmTermination(record);
    if (!confirmed) {
      throw new FactoryUnconfirmedTerminationError(
        record.runId,
        record.executionId,
        record.terminationFailure ?? "the termination could not be confirmed"
      );
    }
    record.activeAttempts = 0;
    record.pendingControl = null;
    record.state = "stopped";
    record.lockRetained = false;
    return this.toSnapshot(record);
  }

  private async confirmTermination(record: ExecutionRecord): Promise<boolean> {
    try {
      const outcome = await withTerminationTimeout(
        this.termination.terminate({
          runId: record.runId,
          executionId: record.executionId
        }),
        this.terminationTimeoutMs
      );
      if (outcome === "timeout") {
        this.markUnconfirmed(
          record,
          `the termination did not complete within ${this.terminationTimeoutMs} ms`
        );
        return false;
      }
      record.terminationFailure = null;
      return true;
    } catch (error) {
      const reason =
        error instanceof UnconfirmedTerminationError
          ? `${error.message} (pid=${String(error.pid)})`
          : error instanceof Error
            ? error.message
            : String(error);
      this.markUnconfirmed(record, reason);
      return false;
    }
  }

  private markUnconfirmed(record: ExecutionRecord, reason: string): void {
    record.quarantined = true;
    record.lockRetained = true;
    record.terminationFailure = reason;
  }

  private toSnapshot(record: ExecutionRecord): FactoryExecutionSnapshot {
    return {
      runId: record.runId,
      executionId: record.executionId,
      state: record.state,
      activeAttempts: record.activeAttempts,
      pendingControl: record.pendingControl,
      lockRetained: record.lockRetained,
      quarantined: record.quarantined,
      terminationFailure: record.terminationFailure
    };
  }
}