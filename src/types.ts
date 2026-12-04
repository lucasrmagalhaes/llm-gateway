export type Role = "system" | "user" | "assistant";

export interface ChatMessage {
  role: Role;
  content: string;
}

export interface ApiKey {
  id: string;
  secret: string;
  userId: string;
  dailyBudgetUsd: number;
  rpm: number;
}

export interface CatalogModel {
  id: string;
  provider: string;
  upstreamModel: string;
  inputPerMillion: number;
  outputPerMillion: number;
  fallbacks: string[];
  description: string;
}

export interface CompletionResult {
  content: string;
  finishReason: "stop" | "length";
  promptTokens: number;
  completionTokens: number;
  provider: string;
  upstreamModel: string;
}

export interface ProviderCall {
  model: string;
  messages: ChatMessage[];
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}

/** Pedaço de uma resposta em streaming, já no vocabulário do gateway. */
export type StreamEvent =
  | { type: "delta"; text: string }
  | {
      type: "done";
      finishReason: "stop" | "length";
      promptTokens: number;
      completionTokens: number;
      upstreamModel: string;
    };

export interface StreamCall extends ProviderCall {
  /** Cancela a chamada ao provedor, por exemplo quando o cliente fecha a conexão. */
  signal?: AbortSignal;
}

export interface Provider {
  name: string;
  isConfigured(): boolean;
  complete(call: ProviderCall): Promise<CompletionResult>;
  /** Emite zero ou mais deltas e termina com exatamente um evento done. */
  stream(call: StreamCall): AsyncIterable<StreamEvent>;
}

export type CacheKind = "exact" | "semantic" | "miss";

export interface Attempt {
  provider: string;
  modelId: string;
  outcome: "ok" | "error" | "skipped_unconfigured" | "skipped_circuit_open";
  latencyMs: number;
  message?: string;
}
