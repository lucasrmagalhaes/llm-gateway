import type { ChatMessage, CompletionResult, Provider, ProviderCall } from "../types.js";
import { asRecord, type FetchImpl, postJson } from "./http.js";

export function toGeminiBody(messages: ChatMessage[], temperature: number, maxTokens: number): Record<string, unknown> {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  const contents = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: message.content }],
    }));
  if (contents.length === 0 || contents[0]?.role !== "user") {
    contents.unshift({ role: "user", parts: [{ text: "." }] });
  }
  return {
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents,
    generationConfig: { temperature, maxOutputTokens: maxTokens },
  };
}

export function createGeminiProvider(options: { apiKey: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "gemini",
    isConfigured: () => options.apiKey.length > 0,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(call.model)}:generateContent`;
      const payload = await postJson({
        url,
        // A chave vai no cabeçalho, não na query string, para não aparecer em log de proxy.
        headers: { "x-goog-api-key": options.apiKey },
        body: toGeminiBody(call.messages, call.temperature, call.maxTokens),
        timeoutMs: call.timeoutMs,
        provider: "gemini",
        fetchImpl: options.fetchImpl,
      });
      const body = asRecord(payload);
      const candidates = Array.isArray(body.candidates) ? body.candidates : [];
      const content = asRecord(asRecord(candidates[0]).content);
      const parts = Array.isArray(content.parts) ? content.parts : [];
      const text = parts
        .map((part) => asRecord(part).text)
        .filter((part): part is string => typeof part === "string")
        .join("");
      const usage = asRecord(body.usageMetadata);
      const finish = asRecord(candidates[0]).finishReason === "MAX_TOKENS" ? "length" : "stop";
      return {
        content: text,
        finishReason: finish,
        promptTokens: typeof usage.promptTokenCount === "number" ? usage.promptTokenCount : 0,
        completionTokens:
          typeof usage.candidatesTokenCount === "number"
            ? usage.candidatesTokenCount
            : Math.max(1, Math.ceil(text.length / 4)),
        provider: "gemini",
        upstreamModel: call.model,
      };
    },
  };
}
