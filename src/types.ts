export type Role = "system" | "user" | "assistant" | "tool";

/** Dado opaco que um provedor manda com uma chamada e quer de volta com o resultado. Os outros o ignoram. */
export interface ProviderState {
  provider: string;
  value: string;
}

/** Chamada de ferramenta pedida pelo modelo, no vocabulário do gateway. */
export interface ToolCall {
  id: string;
  name: string;
  /** Texto JSON, como na OpenAI. Vem do modelo, então pode ser inválido. */
  arguments: string;
  /** Assinatura do Gemini ou raciocínio da Anthropic. Nunca vai ao cliente. */
  state?: ProviderState;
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
 * Um adaptador traduz cada campo presente, o recusa em `unsupported` ou o declara em `ignored`. Nunca o
 * descarta calado.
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
   * false quando o provedor recusa ou ignora temperature e top_p nesse modelo. O gateway então não manda nenhum
   * dos dois e avisa o cliente que os pediu.
   */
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

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface CompletionResult {
  content: string;
  /** Ausente quando o modelo não chamou ferramenta. */
  toolCalls?: ToolCall[];
  finishReason: FinishReason;
  promptTokens: number;
  completionTokens: number;
  /** O provedor não informou os tokens de saída: `completionTokens` é a estimativa do gateway. */
  completionTokensEstimated?: true;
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
  | { type: "tool_start"; index: number; id: string; name: string; state?: ProviderState }
  /** Fragmento dos argumentos. Juntar os fragmentos de um mesmo índice dá o texto inteiro. */
  | { type: "tool_arguments"; index: number; text: string }
  | {
      type: "done";
      finishReason: FinishReason;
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
  /** Nome do primeiro parâmetro que este modelo não aceita, no vocabulário da OpenAI, ou null. */
  unsupported(model: CatalogModel, options: RequestedOptions): string | null;
  /**
   * Parâmetros que este modelo não usa, mas que não impedem o atendimento. O roteador os tira da chamada e o
   * cliente é avisado de cada um.
   */
  ignored(model: CatalogModel, options: RequestedOptions): string[];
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
  /** Só na tentativa que falhou depois de gastar tokens: o custo do que o provedor informou. */
  costNano?: number;
}
