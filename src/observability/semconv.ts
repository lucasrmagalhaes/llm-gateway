import { GatewayError, ProviderError } from "../errors.js";
import type { ChatMessage } from "../types.js";

/**
 * Nomes das convenções semânticas que o gateway emite.
 *
 * GenAI: repositório open-telemetry/semantic-conventions-genai, versão v0.1.0 (21/11/2026), que
 * substituiu a parte GenAI de open-telemetry/semantic-conventions. Os nomes estão em desenvolvimento
 * e mudaram nessa versão (as métricas `gen_ai.client.operation.duration` e `gen_ai.client.token.usage`
 * viraram `gen_ai.client.inference.*`), por isso ficam aqui, num lugar só, e não importados de
 * `@opentelemetry/semantic-conventions/incubating`.
 * HTTP, `server.*`, `error.type` e `user.id`: convenções estáveis do OpenTelemetry.
 */
export const GENAI_SCHEMA_URL = "https://opentelemetry.io/schemas/semconv-genai-dev/0.1.0-dev";

export const SERVICE_VERSION = "0.1.0";

/** Rota instrumentada. O nome do span do servidor segue a convenção HTTP: `{método} {rota}`. */
export const CHAT_ROUTE = "/v1/chat/completions";

/** Valor de `gen_ai.operation.name` dos pedidos de chat completions. */
export const CHAT_OPERATION = "chat";

/**
 * Atributos com texto de prompt ou de resposta. Só são gravados com opção explícita, e os
 * exportadores os tiram dos destinos que não podem recebê-los.
 */
export const CONTENT_ATTRIBUTES = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions"];

export const METRICS = {
  inferenceDuration: "gen_ai.client.inference.duration",
  inputTokens: "gen_ai.client.inference.operation.input_tokens",
  outputTokens: "gen_ai.client.inference.operation.output_tokens",
  usageInputTokens: "gen_ai.client.inference.usage.input_tokens",
  usageOutputTokens: "gen_ai.client.inference.usage.output_tokens",
  timeToFirstChunk: "gen_ai.client.inference.time_to_first_chunk",
  timePerOutputChunk: "gen_ai.client.inference.time_per_output_chunk",
  httpServerDuration: "http.server.request.duration",
  // Os nomes do gateway não repetem os do GET /metrics depois da conversão do collector para o
  // Prometheus (llm_gateway.request.cost vira llm_gateway_request_cost_total), para as duas fontes
  // não se misturarem quando o mesmo Prometheus lê as duas.
  cost: "llm_gateway.request.cost",
  costSaved: "llm_gateway.cache.saved_cost",
  cacheLookups: "llm_gateway.cache.lookups",
  fallbacks: "llm_gateway.request.fallbacks",
  attempts: "llm_gateway.provider.attempts",
  circuitState: "llm_gateway.provider.circuit_state",
} as const;

/** Limites sugeridos pela convenção GenAI para durações, em segundos. */
export const GENAI_DURATION_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

/** Limites sugeridos pela convenção GenAI para contagens de tokens. */
export const GENAI_TOKEN_BUCKETS = [
  1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864,
];

/** Limites da convenção HTTP para `http.server.request.duration`, em segundos. */
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

/**
 * Nome do provedor em `gen_ai.provider.name`. Quando a convenção tem um valor conhecido, ele é
 * obrigatório: o Gemini da API `generativelanguage.googleapis.com` é `gcp.gemini`. O mock não tem
 * valor conhecido e usa o próprio nome, como a convenção permite.
 */
const PROVIDER_NAMES: Record<string, string> = {
  openai: "openai",
  anthropic: "anthropic",
  gemini: "gcp.gemini",
  groq: "groq",
  deepseek: "deepseek",
  mock: "mock",
};

export function genAiProviderName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}

/** Valor do disjuntor em `llm_gateway.provider.circuit_state`, o mesmo de `llm_gateway_circuit_state` no /metrics. */
export const CIRCUIT_VALUES = { closed: 0, half_open: 1, open: 2 } as const;

/**
 * `error.type` de uma tentativa: o status HTTP do provedor, um nome curto quando não houve resposta
 * (`timeout`, `network_error`, `stream_error`), o código do gateway (`client_closed`) ou o nome da exceção.
 */
export function attemptErrorType(error: unknown): string {
  if (error instanceof ProviderError) return error.errorType;
  if (error instanceof GatewayError) return error.code;
  if (error instanceof Error && error.name) return error.name;
  return "_OTHER";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Classe do erro, para `exception.type`. */
export function exceptionName(error: unknown): string {
  return error instanceof Error && error.name ? error.name.slice(0, 64) : "_OTHER";
}

/**
 * Descrição de um erro para o status e o evento de exceção dos spans, montada só com o que o gateway
 * controla: a classe do erro, o provedor e o código. O status vai a todos os destinos, sem a regra de
 * conteúdo, e a mensagem original pode trazer o que não deveria sair: a de um provedor às vezes repete
 * trecho do pedido ou da chave (o 401 da OpenAI mostra um pedaço dela). A mensagem inteira continua na
 * resposta ao cliente e, nos erros internos, no log do gateway.
 */
export function errorSummary(error: unknown): string {
  if (error instanceof ProviderError) return `Falha no provedor ${error.provider}: ${error.errorType}.`;
  if (error instanceof GatewayError) return `Erro do gateway: ${error.code}.`;
  return `Erro interno: ${exceptionName(error)}.`;
}

/**
 * `gen_ai.input.messages` no formato da convenção: uma parte de texto por mensagem, na ordem enviada
 * ao modelo. A convenção atual pede valor estruturado, mas a API JavaScript 1.9 do OpenTelemetry só
 * aceita atributos primitivos em spans. Vai como string JSON, como na versão anterior da convenção e
 * como o Langfuse lê.
 */
export function inputMessagesJson(messages: ChatMessage[]): string {
  return JSON.stringify(
    messages.map((message) => ({ role: message.role, parts: [{ type: "text", content: message.content }] })),
  );
}

/** `gen_ai.output.messages`: a resposta do assistente. O motivo de parada vai em `gen_ai.response.finish_reasons`. */
export function outputMessagesJson(content: string): string {
  return JSON.stringify([{ role: "assistant", parts: [{ type: "text", content }] }]);
}
