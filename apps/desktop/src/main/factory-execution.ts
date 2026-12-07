import type { AdmissionSnapshot, InferenceAdmissionScheduler } from "@kripl/core";
import {
  LocalOpenAIProvider,
  normalizeLocalOpenAIBaseUrl,
  type LocalInferenceMessage,
  type LocalInferenceRequest,
  type LocalInferenceResult
} from "@kripl/local-openai-provider";
import { sharedAdmissionEndpoint, sharedAdmissionScheduler } from "./admission.js";

export interface FactoryInferenceTurnRequest {
  requestId: string;
  modelId: string;
  messages: ReadonlyArray<LocalInferenceMessage>;
  tokens?: number;
  signal?: AbortSignal;
}

interface CachedFactoryProvider {
  endpoint: string;
  scheduler: InferenceAdmissionScheduler;
  provider: LocalOpenAIProvider;
}

let cachedFactoryProvider: CachedFactoryProvider | undefined;

function factoryInferenceProvider(): LocalOpenAIProvider {
  const scheduler = sharedAdmissionScheduler();
  const endpoint = normalizeLocalOpenAIBaseUrl(sharedAdmissionEndpoint());
  if (
    cachedFactoryProvider &&
    cachedFactoryProvider.endpoint === endpoint &&
    cachedFactoryProvider.scheduler === scheduler
  ) {
    return cachedFactoryProvider.provider;
  }
  const provider = new LocalOpenAIProvider({
    baseUrl: endpoint,
    admission: scheduler
  });
  cachedFactoryProvider = { endpoint, scheduler, provider };
  return provider;
}

export function runFactoryInferenceTurn(
  request: FactoryInferenceTurnRequest
): Promise<LocalInferenceResult> {
  const provider = factoryInferenceProvider();
  const inferenceRequest: LocalInferenceRequest = {
    requestId: request.requestId,
    modelId: request.modelId,
    messages: request.messages
  };
  if (request.tokens !== undefined) {
    inferenceRequest.tokens = request.tokens;
  }
  if (request.signal !== undefined) {
    inferenceRequest.signal = request.signal;
  }
  return provider.send(inferenceRequest);
}

export function factoryAdmissionSnapshot(): AdmissionSnapshot {
  return sharedAdmissionScheduler().snapshot();
}