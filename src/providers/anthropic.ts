import type { ChatMessage, CompletionResult, Provider, ProviderCall, StreamCall, StreamEvent } from "../types.js";
import { asRecord, type FetchImpl, postJson, serverOf } from "./http.js";
import { parseSseJson, postSse, StreamTally, streamError } from "./sse.js";

export function splitAnthropicMessages(messages: ChatMessage[]): {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  const dialog = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? ("assistant" as const) : ("user" as const),
      content: message.content,
    }));
  if (dialog.length === 0 || dialog[0]?.role !== "user") {
    dialog.unshift({ role: "user", content: "." });
  }
  return { system, messages: dialog };
}

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

/**
 * Modelos em que o thinking adaptativo fica sempre ligado (Claude Opus 5.6 e Sonnet 5.6).
 * Neles `thinking: {type: "disabled"}`, `{type: "between_tools"}` e `budget_tokens` dão 400, e
 * `temperature`, `top_p` e `top_k` podem dar 400.
 */
export function hasAlwaysOnThinking(model: string): boolean {
  return /^claude-(opus|sonnet)-5-6\b/.test(model);
}

const SAMPLING_FIELDS = ["temperature", "top_p", "top_k"] as const;

/**
 * Última barreira antes da Anthropic. Vale para qualquer origem dos campos: catálogo padrão,
 * GATEWAY_CATALOG_FILE ou temperature vinda do cliente. Nos modelos de thinking sempre ligado,
 * tira os campos de amostragem e troca qualquer thinking que não seja adaptativo por
 * `{type: "adaptive"}`, sem budget_tokens.
 */
export function sanitizeAnthropicBody(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.model !== "string" || !hasAlwaysOnThinking(body.model)) return body;
  const clean: Record<string, unknown> = { ...body };
  for (const field of SAMPLING_FIELDS) delete clean[field];
  if (clean.thinking !== undefined) {
    const thinking = asRecord(clean.thinking);
    if (thinking.type === "adaptive") {
      const { budget_tokens: _ignored, ...rest } = thinking;
      clean.thinking = rest;
    } else {
      clean.thinking = { type: "adaptive" };
    }
  }
  return clean;
}

function anthropicRequest(apiKey: string, call: ProviderCall, stream: boolean) {
  const split = splitAnthropicMessages(call.messages);
  // Nos modelos de thinking sempre ligado, um turno assistant no fim (prefill) dá 400. Como 400 não
  // é repetível, o erro também pararia a cadeia de fallback. Fecha o diálogo com um turno user.
  if (hasAlwaysOnThinking(call.model) && split.messages.at(-1)?.role === "assistant") {
    split.messages.push({ role: "user", content: "." });
  }
  return {
    url: ANTHROPIC_URL,
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: sanitizeAnthropicBody({
      ...call.upstreamParams,
      model: call.model,
      max_tokens: call.maxTokens,
      temperature: call.temperature,
      system: split.system || undefined,
      messages: split.messages,
      stream: stream || undefined,
    }),
    timeoutMs: call.timeoutMs,
    provider: "anthropic",
  };
}

/**
 * Eventos da Messages API: message_start traz o uso de entrada, content_block_start diz o tipo de
 * cada bloco, content_block_delta traz o texto e message_delta traz o motivo de parada e o uso de
 * saída. A resposta pode abrir com blocos thinking: só os deltas de blocos do tipo text viram texto.
 */
async function* streamAnthropic(apiKey: string, fetchImpl: FetchImpl, call: StreamCall): AsyncGenerator<StreamEvent> {
  const tally = new StreamTally(call.model);
  const messages = postSse({ ...anthropicRequest(apiKey, call, true), fetchImpl, signal: call.signal });
  const blockTypes = new Map<number, string>();
  for await (const message of messages) {
    const event = asRecord(parseSseJson("anthropic", message.data));
    if (event.type === "message_start") {
      const start = asRecord(event.message);
      if (typeof start.model === "string") tally.upstreamModel = start.model;
      const usage = asRecord(start.usage);
      if (typeof usage.input_tokens === "number") tally.promptTokens = usage.input_tokens;
    } else if (event.type === "content_block_start") {
      const block = asRecord(event.content_block);
      if (typeof event.index === "number" && typeof block.type === "string") blockTypes.set(event.index, block.type);
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        yield tally.delta(block.text);
      }
    } else if (event.type === "content_block_delta") {
      const delta = asRecord(event.delta);
      // Sem content_block_start para o índice, vale o tipo do delta.
      const blockType = typeof event.index === "number" ? blockTypes.get(event.index) : undefined;
      const isText = blockType === undefined || blockType === "text";
      if (isText && delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        yield tally.delta(delta.text);
      }
    } else if (event.type === "message_delta") {
      if (asRecord(event.delta).stop_reason === "max_tokens") tally.finishReason = "length";
      const usage = asRecord(event.usage);
      if (typeof usage.output_tokens === "number") tally.completionTokens = usage.output_tokens;
    } else if (event.type === "error") {
      throw streamError("anthropic", String(asRecord(event.error).message ?? ""));
    } else if (event.type === "message_stop") {
      break;
    }
  }
  yield tally.done();
}

export function createAnthropicProvider(options: { apiKey: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "anthropic",
    server: serverOf(ANTHROPIC_URL),
    isConfigured: () => options.apiKey.length > 0,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        ...anthropicRequest(options.apiKey, call, false),
        fetchImpl: options.fetchImpl,
      });
      const body = asRecord(payload);
      const blocks = Array.isArray(body.content) ? body.content : [];
      // A resposta pode começar com blocos thinking. O texto vem só dos blocos do tipo text.
      const text = blocks
        .map((block) => asRecord(block))
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .filter((part): part is string => typeof part === "string")
        .join("");
      const usage = asRecord(body.usage);
      return {
        content: text,
        finishReason: body.stop_reason === "max_tokens" ? "length" : "stop",
        promptTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : 0,
        completionTokens:
          typeof usage.output_tokens === "number" ? usage.output_tokens : Math.max(1, Math.ceil(text.length / 4)),
        provider: "anthropic",
        upstreamModel: typeof body.model === "string" ? body.model : call.model,
      };
    },
    stream: (call) => streamAnthropic(options.apiKey, options.fetchImpl, call),
  };
}
