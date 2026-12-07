import {
  InferenceAdmissionScheduler,
  type AdmissionSnapshot
} from "@kripl/core";
import { normalizeLocalOpenAIBaseUrl } from "@kripl/local-openai-provider";

const ADMISSION_POLL_INTERVAL_MS = 25;
const DEFAULT_ADMISSION_CAPACITY = 1;

let admissionScheduler: InferenceAdmissionScheduler | undefined;
let admissionEndpoint: string | undefined;
let admissionModelId: string | undefined;
let admissionTokenBudget: number | undefined;
let nextAdmissionId = 1;

function admissionServerId(normalizedEndpoint: string): string {
  return `desktop-local:${normalizedEndpoint}`;
}

function admissionIsQuiescent(snapshot: AdmissionSnapshot): boolean {
  return (
    snapshot.waiting.length === 0 &&
    snapshot.servers.every((server) => server.free === server.capacity)
  );
}

export function reconfigureAdmission(
  endpoint: string,
  modelId: string,
  tokenBudget?: number
): void {
  const normalized = normalizeLocalOpenAIBaseUrl(endpoint);
  if (
    admissionScheduler &&
    admissionEndpoint === normalized &&
    admissionModelId === modelId &&
    admissionTokenBudget === tokenBudget
  ) {
    return;
  }
  if (
    admissionScheduler &&
    !admissionIsQuiescent(admissionScheduler.snapshot())
  ) {
    return;
  }
  admissionScheduler = new InferenceAdmissionScheduler({
    servers: [
      {
        id: admissionServerId(normalized),
        url: normalized,
        capacity: DEFAULT_ADMISSION_CAPACITY,
        modelIds: [modelId]
      }
    ],
    validateEndpoint: normalizeLocalOpenAIBaseUrl,
    ...(tokenBudget !== undefined ? { tokenBudget } : {})
  });
  admissionEndpoint = normalized;
  admissionModelId = modelId;
  admissionTokenBudget = tokenBudget;
}

export function sharedAdmissionScheduler(): InferenceAdmissionScheduler {
  if (!admissionScheduler) {
    throw new Error("Shared admission scheduler is not configured.");
  }
  return admissionScheduler;
}

export function sharedAdmissionEndpoint(): string {
  if (!admissionEndpoint) {
    throw new Error("Shared admission scheduler is not configured.");
  }
  return admissionEndpoint;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(String(signal.reason ?? "admission request aborted"));
}

function delayBeforeAdmissionPoll(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal!));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ADMISSION_POLL_INTERVAL_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForAdmission(
  requestId: string,
  signal: AbortSignal | undefined
): Promise<void> {
  for (;;) {
    if (signal?.aborted === true) throw abortReason(signal);
    await delayBeforeAdmissionPoll(signal);
    const snapshot = sharedAdmissionScheduler().snapshot();
    if (!snapshot.waiting.some((entry) => entry.requestId === requestId)) return;
  }
}

export async function runAdmitted<T>(
  modelId: string,
  fn: () => T | Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const scheduler = sharedAdmissionScheduler();
  const requestId = `desktop-inference-${nextAdmissionId++}`;
  const decision = scheduler.submit({ requestId, modelId });
  if (decision.status === "waiting") {
    try {
      await waitForAdmission(requestId, signal);
    } catch (error) {
      try {
        scheduler.release(requestId);
      } catch {
      }
      throw error;
    }
  }
  try {
    return await fn();
  } finally {
    scheduler.release(requestId);
  }
}