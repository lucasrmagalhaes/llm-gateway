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
  /** false quando o provedor recusa temperature nesse modelo. O gateway então não manda o campo. */
  acceptsTemperature?: boolean;
  /**
   * Campos fixos somados ao corpo enviado ao provedor, como reasoning_effort.
   * No Gemini eles entram em generationConfig. Modelo, mensagens e limites do pedido têm prioridade.
   */
  upstreamParams?: Record<string, unknown>;
  /**
   * Piso do limite de saída enviado ao provedor. Serve aos modelos cujo raciocínio não desliga e
   * conta no limite: abaixo do piso, o pedido sobe para ele. Acima, vale o limite do pedido.
   */
  minOutputTokens?: number;
}

export interface CompletionResult {
  content: string;
  finishReason: "stop" | "length";
  promptTokens: number;
  completionTokens: number;
  /** O provedor não informou os tokens de saída: `completionTokens` é a estimativa do gateway. */
  completionTokensEstimated?: true;
  provider: string;
  upstreamModel: string;
}

export interface ProviderCall {
  model: string;
  messages: ChatMessage[];
  /** Ausente quando o modelo não aceita o campo. */
  temperature?: number;
  maxTokens: number;
  timeoutMs: number;
  /** Vem de upstreamParams, no catálogo. */
  upstreamParams?: Record<string, unknown>;
}

/** Pedaço de uma resposta em streaming, já no vocabulário do gateway. */
export type StreamEvent =
  | { type: "delta"; text: string }
  | {
      type: "done";
      finishReason: "stop" | "length";
      promptTokens: number;
      completionTokens: number;
      /** O provedor não informou os tokens de saída: `completionTokens` é a estimativa do gateway. */
      completionTokensEstimated?: true;
      upstreamModel: string;
    };

export interface StreamCall extends ProviderCall {
  /** Cancela a chamada ao provedor, por exemplo quando o cliente fecha a conexão. */
  signal?: AbortSignal;
}

/** Host e porta de uma API de provedor, como aparecem em `server.address` e `server.port` nos traces. */
export interface ServerAddress {
  address: string;
  port: number;
}

export interface Provider {
  name: string;
  /** Ausente quando o modelo roda no próprio processo, como o mock. */
  server?: ServerAddress;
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
