import type {
  AdmissionDecision,
  AdmissionRequest,
  AdmissionSnapshot,
  ModelDescriptor,
  ModelProvider,
  ModelProviderHealth
} from "@kripl/core";
import { localModelsUrl, normalizeLocalOpenAIBaseUrl } from "./endpoint-policy.js";

const ADMISSION_POLL_INTERVAL_MS = 25;
const INFERENCE_ROLES = ["system", "user", "assistant"] as const;

export interface LocalOpenAIAdmissionScheduler {
  submit(request: AdmissionRequest): AdmissionDecision;
  release(requestId: string): void;
  snapshot(): AdmissionSnapshot;
}

export interface LocalInferenceMessage {
  role: (typeof INFERENCE_ROLES)[number];
  content: string;
}

export interface LocalInferenceRequest {
  requestId: string;
  modelId: string;
  messages: ReadonlyArray<LocalInferenceMessage>;
  tokens?: number;
  signal?: AbortSignal;
}

export interface LocalInferenceResult {
  modelId: string;
  content: string;
  inputTokens: number;
  outputTokens: number;
}

interface OpenAIChatUsage {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
}

interface OpenAIChatChoice {
  message?: { content?: unknown };
}

interface OpenAIChatPayload {
  model?: unknown;
  choices?: unknown;
  usage?: OpenAIChatUsage;
}

interface OpenAIModelRecord {
  id?: unknown;
  /** LM Studio and some servers report the context window here. */
  max_context_size?: unknown;
  /** LM Studio native API (>=0.3) field name for the configured limit. */
  max_context_length?: unknown;
  /** LM Studio: context length actually loaded right now. */
  loaded_context_length?: unknown;
  context_window?: unknown;
  max_model_len?: unknown;
}

interface OpenAIModelsPayload {
  data?: unknown;
}

export interface LocalOpenAIProviderOptions {
  baseUrl: string;
  requestTimeoutMs?: number;
  admission?: LocalOpenAIAdmissionScheduler;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return undefined;
  // Guard against servers that report absurd values (e.g. 2^31 placeholders).
  return value > 1_048_576 ? undefined : value;
}

export class LocalOpenAIProvider implements ModelProvider {
  readonly id = "model:local-openai";
  readonly baseUrl: string;

  private readonly requestTimeoutMs: number;
  private readonly admission: LocalOpenAIAdmissionScheduler | null;

  constructor(options: LocalOpenAIProviderOptions) {
    this.baseUrl = normalizeLocalOpenAIBaseUrl(options.baseUrl);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 2_500;
    const admission = options.admission ?? null;
    if (
      admission !== null &&
      (typeof admission.submit !== "function" ||
        typeof admission.release !== "function" ||
        typeof admission.snapshot !== "function")
    ) {
      throw new Error("admission scheduler requires submit, release and snapshot methods.");
    }
    this.admission = admission;
  }

  async send(request: LocalInferenceRequest): Promise<LocalInferenceResult> {
    this.validateInferenceRequest(request);
    const admission = this.admission;
    if (admission === null) {
      return this.performInference(request);
    }
    await this.acquireAdmission(admission, request);
    try {
      return await this.performInference(request);
    } finally {
      admission.release(request.requestId);
    }
  }

  private validateInferenceRequest(request: LocalInferenceRequest): void {
    if (typeof request?.requestId !== "string" || !request.requestId.trim()) {
      throw new Error("inference request requires a non-empty requestId.");
    }
    if (typeof request.modelId !== "string" || !request.modelId.trim()) {
      throw new Error(`inference request "${request.requestId}" requires a non-empty modelId.`);
    }
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new Error(`inference request "${request.requestId}" requires at least one message.`);
    }
    for (const message of request.messages) {
      if (
        !message ||
        typeof message.content !== "string" ||
        !INFERENCE_ROLES.includes(message.role)
      ) {
        throw new Error(`inference request "${request.requestId}" has an invalid message.`);
      }
    }
  }

  private async acquireAdmission(
    admission: LocalOpenAIAdmissionScheduler,
    request: LocalInferenceRequest
  ): Promise<void> {
    const admissionRequest: AdmissionRequest = {
      requestId: request.requestId,
      modelId: request.modelId,
      ...(request.tokens !== undefined ? { tokens: request.tokens } : {})
    };
    const decision = admission.submit(admissionRequest);
    if (decision.status === "admitted") return;
    for (;;) {
      await this.delayBeforePoll(request.signal);
      const snapshot = admission.snapshot();
      if (!snapshot.waiting.some((entry) => entry.requestId === request.requestId)) {
        return;
      }
    }
  }

  private async delayBeforePoll(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted === true) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error(String(signal.reason ?? "inference request aborted"));
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error(String(signal?.reason ?? "inference request aborted"))
        );
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ADMISSION_POLL_INTERVAL_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private inferenceSignal(userSignal: AbortSignal | undefined): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    if (!userSignal) return timeoutSignal;
    const controller = new AbortController();
    const forward = (source: AbortSignal): void => {
      if (source.aborted) {
        controller.abort(source.reason);
        return;
      }
      source.addEventListener(
        "abort",
        () => controller.abort(source.reason),
        { once: true }
      );
    };
    forward(timeoutSignal);
    forward(userSignal);
    return controller.signal;
  }

  private async performInference(request: LocalInferenceRequest): Promise<LocalInferenceResult> {
    const url = new URL("chat/completions", `${this.baseUrl}/`).toString();
    const response = await fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({
        model: request.modelId,
        messages: request.messages.map(({ role, content }) => ({ role, content })),
        stream: false
      }),
      signal: this.inferenceSignal(request.signal)
    });

    if (!response.ok) {
      throw new Error(`Local model server returned HTTP ${response.status}.`);
    }

    const payload = (await response.json()) as OpenAIChatPayload;
    const choices = Array.isArray(payload.choices) ? (payload.choices as OpenAIChatChoice[]) : [];
    const messageContent = choices[0]?.message?.content;
    const usage = payload.usage;
    return {
      modelId:
        typeof payload.model === "string" && payload.model.trim() ? payload.model : request.modelId,
      content: typeof messageContent === "string" ? messageContent : "",
      inputTokens: finiteNumber(usage?.prompt_tokens),
      outputTokens: finiteNumber(usage?.completion_tokens)
    };
  }

  async health(): Promise<ModelProviderHealth> {
    try {
      await this.listModels();
      return { status: "ready", endpoint: this.baseUrl };
    } catch (error) {
      return {
        status: "offline",
        endpoint: this.baseUrl,
        message: errorMessage(error)
      };
    }
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const response = await fetch(localModelsUrl(this.baseUrl), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    });

    if (!response.ok) {
      throw new Error(`Local model server returned HTTP ${response.status}.`);
    }

    const payload = (await response.json()) as OpenAIModelsPayload;
    if (!Array.isArray(payload.data)) {
      throw new Error("Local model server returned an invalid /models payload.");
    }

    const models: ModelDescriptor[] = [];
    for (const item of payload.data as OpenAIModelRecord[]) {
      if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
      const id = item.id.trim();
      const contextWindow = positiveInt(
        item.max_context_size ??
          item.max_context_length ??
          item.loaded_context_length ??
          item.context_window ??
          item.max_model_len
      );
      models.push({
        provider: "local-openai",
        id,
        name: id,
        local: true,
        input: ["text"],
        ...(contextWindow ? { contextWindow } : {})
      });
    }

    if (!models.some((model) => model.contextWindow)) {
      const lmStudioContext = await this.fetchLmStudioContextWindows();
      for (const model of models) {
        if (model.contextWindow) continue;
        const contextWindow = lmStudioContext.get(model.id.toLowerCase());
        if (contextWindow) model.contextWindow = contextWindow;
      }
    }

    return models;
  }

  /**
   * LM Studio's OpenAI-compatible /v1/models often omits the context size,
   * but its native API on the same port reports max_context_length. Used
   * only as a fallback when nothing was reported above.
   *
   * The native endpoint can take several seconds to answer while a large
   * model is loaded, so it gets a longer timeout than the /v1 probe.
   */
  private async fetchLmStudioContextWindows(): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    let url: URL;
    try {
      url = new URL(this.baseUrl);
    } catch {
      return found;
    }
    url.pathname = "/api/v0/models";
    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(Math.max(this.requestTimeoutMs, 8_000))
      });
      if (!response.ok) return found;
      const payload = (await response.json()) as OpenAIModelsPayload;
      if (!Array.isArray(payload.data)) return found;
      for (const item of payload.data as OpenAIModelRecord[]) {
        if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
        const contextWindow = positiveInt(
          item.max_context_size ??
            item.max_context_length ??
            item.loaded_context_length ??
            item.context_window
        );
        if (contextWindow) found.set(item.id.trim().toLowerCase(), contextWindow);
      }
    } catch {
      // Native LM Studio API unavailable — the OpenAI-compatible list stands.
    }
    return found;
  }
}
