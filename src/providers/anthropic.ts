import type { ChatMessage, CompletionResult, Provider, ProviderCall, StreamCall, StreamEvent } from "../types.js";
import { asRecord, type FetchImpl, postJson } from "./http.js";
import { postSse, StreamTally, streamError } from "./sse.js";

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

function anthropicRequest(apiKey: string, call: ProviderCall, stream: boolean) {
  const split = splitAnthropicMessages(call.messages);
  return {
    url: ANTHROPIC_URL,
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: {
      ...call.upstreamParams,
      model: call.model,
      max_tokens: call.maxTokens,
      temperature: call.temperature,
      system: split.system || undefined,
      messages: split.messages,
      stream: stream || undefined,
    },
    timeoutMs: call.timeoutMs,
    provider: "anthropic",
  };
}

/**
 * Eventos da Messages API: message_start traz o uso de entrada, content_block_delta traz o texto
 * e message_delta traz o motivo de parada e o uso de saída.
 */
async function* streamAnthropic(apiKey: string, fetchImpl: FetchImpl, call: StreamCall): AsyncGenerator<StreamEvent> {
  const tally = new StreamTally(call.model);
  const messages = postSse({ ...anthropicRequest(apiKey, call, true), fetchImpl, signal: call.signal });
  for await (const message of messages) {
    const event = asRecord(JSON.parse(message.data));
    if (event.type === "message_start") {
      const start = asRecord(event.message);
      if (typeof start.model === "string") tally.upstreamModel = start.model;
      const usage = asRecord(start.usage);
      if (typeof usage.input_tokens === "number") tally.promptTokens = usage.input_tokens;
    } else if (event.type === "content_block_delta") {
      const delta = asRecord(event.delta);
      if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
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
    isConfigured: () => options.apiKey.length > 0,
    unsupported: () => null,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        ...anthropicRequest(options.apiKey, call, false),
        fetchImpl: options.fetchImpl,
      });
      const body = asRecord(payload);
      const blocks = Array.isArray(body.content) ? body.content : [];
      const text = blocks
        .map((block) => asRecord(block).text)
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
