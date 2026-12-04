import type { ChatMessage, CompletionResult, Provider, ProviderCall } from "../types.js";
import { asRecord, type FetchImpl, postJson } from "./http.js";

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

export function createAnthropicProvider(options: { apiKey: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "anthropic",
    isConfigured: () => options.apiKey.length > 0,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const split = splitAnthropicMessages(call.messages);
      const payload = await postJson({
        url: "https://api.anthropic.com/v1/messages",
        headers: {
          "x-api-key": options.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: {
          model: call.model,
          max_tokens: call.maxTokens,
          temperature: call.temperature,
          system: split.system || undefined,
          messages: split.messages,
        },
        timeoutMs: call.timeoutMs,
        provider: "anthropic",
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
  };
}
