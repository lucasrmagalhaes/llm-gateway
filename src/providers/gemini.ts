import type { ChatMessage, CompletionResult, Provider, ProviderCall, StreamCall, StreamEvent } from "../types.js";
import { asRecord, type FetchImpl, postJson, serverOf } from "./http.js";
import { parseSseJson, postSse, StreamTally, streamError } from "./sse.js";

export function toGeminiBody(
  messages: ChatMessage[],
  temperature: number | undefined,
  maxTokens: number,
  upstreamParams?: Record<string, unknown>,
): Record<string, unknown> {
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
    generationConfig: { ...upstreamParams, temperature, maxOutputTokens: maxTokens },
  };
}

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

function geminiRequest(apiKey: string, call: ProviderCall, method: "generateContent" | "streamGenerateContent") {
  const query = method === "streamGenerateContent" ? "?alt=sse" : "";
  return {
    url: `${GEMINI_BASE_URL}/v1beta/models/${encodeURIComponent(call.model)}:${method}${query}`,
    // A chave vai no cabeçalho, não na query string, para não aparecer em log de proxy.
    headers: { "x-goog-api-key": apiKey },
    body: toGeminiBody(call.messages, call.temperature, call.maxTokens, call.upstreamParams),
    timeoutMs: call.timeoutMs,
    provider: "gemini",
  };
}

function candidateText(candidate: Record<string, unknown>): string {
  const parts = asRecord(candidate.content).parts;
  return (Array.isArray(parts) ? parts : [])
    .map((part) => asRecord(part).text)
    .filter((part): part is string => typeof part === "string")
    .join("");
}

/** Com alt=sse, cada evento é um GenerateContentResponse parcial. O uso mais recente é o que vale. */
async function* streamGemini(apiKey: string, fetchImpl: FetchImpl, call: StreamCall): AsyncGenerator<StreamEvent> {
  const tally = new StreamTally(call.model);
  const messages = postSse({ ...geminiRequest(apiKey, call, "streamGenerateContent"), fetchImpl, signal: call.signal });
  for await (const message of messages) {
    const chunk = asRecord(parseSseJson("gemini", message.data));
    if (chunk.error) throw streamError("gemini", String(asRecord(chunk.error).message ?? ""));
    const usage = asRecord(chunk.usageMetadata);
    if (typeof usage.promptTokenCount === "number") tally.promptTokens = usage.promptTokenCount;
    if (typeof usage.candidatesTokenCount === "number") tally.completionTokens = usage.candidatesTokenCount;
    const candidate = asRecord(Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined);
    if (candidate.finishReason === "MAX_TOKENS") tally.finishReason = "length";
    const text = candidateText(candidate);
    if (text.length > 0) yield tally.delta(text);
  }
  yield tally.done();
}

export function createGeminiProvider(options: { apiKey: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "gemini",
    server: serverOf(GEMINI_BASE_URL),
    isConfigured: () => options.apiKey.length > 0,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        ...geminiRequest(options.apiKey, call, "generateContent"),
        fetchImpl: options.fetchImpl,
      });
      const body = asRecord(payload);
      const candidates = Array.isArray(body.candidates) ? body.candidates : [];
      const text = candidateText(asRecord(candidates[0]));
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
    stream: (call) => streamGemini(options.apiKey, options.fetchImpl, call),
  };
}
