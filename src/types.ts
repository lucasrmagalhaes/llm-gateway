export type Role = "system" | "user" | "assistant" | "tool";

/** Chamada de ferramenta pedida pelo modelo, no vocabulário do gateway. */
export interface ToolCall {
  id: string;
  name: string;
  /** Texto JSON, como na OpenAI. Vem do modelo, então pode ser inválido. */
  arguments: string;
  /** Assinatura opaca do Gemini, que precisa voltar com a chamada. Os outros provedores ignoram. */
  signature?: string;
}

export interface ChatMessage {
  role: Role;
  /** Vazio quando a mensagem do assistente só tem chamadas, ou quando a ferramenta não devolveu texto. */
  content: string;
  /** Só em mensagem do assistente. */
  toolCalls?: ToolCall[];
  /** Só em mensagem de ferramenta: a chamada que este resultado responde. */
  toolCallId?: string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  /** JSON Schema dos argumentos. Ausente quando a ferramenta não tem parâmetros. */
  parameters?: Record<string, unknown>;
  strict?: boolean;
}

export type ToolChoice = "auto" | "none" | "required" | { name: string };

export type ResponseFormat =
  | { type: "json_object" }
  | { type: "json_schema"; name: string; description?: string; schema?: Record<string, unknown>; strict?: boolean };

/**
 * Parâmetros opcionais do pedido. Um campo ausente não foi pedido pelo cliente.
 * Um adaptador traduz cada campo presente ou o recusa em `unsupported`. Nunca o descarta calado.
 */
export interface GenerationOptions {
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  topP?: number;
  stop?: string[];
  seed?: number;
  responseFormat?: ResponseFormat;
}

/** O que o cliente pediu de forma explícita, para o adaptador dizer se aceita. */
export interface RequestedOptions extends GenerationOptions {
  temperature?: number;
  stream: boolean;
}

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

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
  /**
   * false quando o provedor recusa ou ignora temperature nesse modelo. O gateway então não manda o campo.
   * No Gemini vale também para top_p.
   */
  acceptsTemperature?: boolean;
  /**
   * Campos fixos somados ao corpo enviado ao provedor, como reasoning_effort.
   * No Gemini eles entram em generationConfig. Modelo, mensagens e limites do pedido têm prioridade.
   */
  upstreamParams?: Record<string, unknown>;
}

export interface CompletionResult {
  content: string;
  /** Ausente quando o modelo não chamou ferramenta. */
  toolCalls?: ToolCall[];
  finishReason: FinishReason;
  promptTokens: number;
  completionTokens: number;
  provider: string;
  upstreamModel: string;
}

export interface ProviderCall extends GenerationOptions {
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
  /** Começo de uma chamada. `index` conta só as chamadas, a partir de 0. */
  | { type: "tool_start"; index: number; id: string; name: string; signature?: string }
  /** Fragmento dos argumentos. Juntar os fragmentos de um mesmo índice dá o texto inteiro. */
  | { type: "tool_arguments"; index: number; text: string }
  | {
      type: "done";
      finishReason: FinishReason;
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
  /** Nome do primeiro parâmetro que este modelo não aceita, no vocabulário da OpenAI, ou null. */
  unsupported(model: CatalogModel, options: RequestedOptions): string | null;
  complete(call: ProviderCall): Promise<CompletionResult>;
  /** Emite zero ou mais pedaços de texto e de chamadas, e termina com exatamente um evento done. */
  stream(call: StreamCall): AsyncIterable<StreamEvent>;
}

/** `coalesced`: a resposta veio de um pedido idêntico que já estava em andamento. */
export type CacheKind = "exact" | "semantic" | "coalesced" | "miss";

export interface Attempt {
  provider: string;
  modelId: string;
  outcome: "ok" | "error" | "skipped_unconfigured" | "skipped_circuit_open" | "skipped_unsupported";
  latencyMs: number;
  message?: string;
}
