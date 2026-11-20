import type { CompletionResult, Provider, ProviderCall } from "../types.js";
import { postJson, type FetchImpl } from "./http.js";
import { readOpenAICompletion } from "./openai.js";

export function createGroqProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "groq",
    isConfigured: () => options.apiKey.length > 0,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        url: `${options.baseUrl.replace(/\/$/, "")}/chat/completions`,
        headers: { authorization: `Bearer ${options.apiKey}` },
        body: {
          model: call.model,
          messages: call.messages,
          temperature: call.temperature,
          max_tokens: call.maxTokens,
        },
        timeoutMs: call.timeoutMs,
        provider: "groq",
        fetchImpl: options.fetchImpl,
      });
      return readOpenAICompletion(payload, "groq", call.model);
    },
  };
}
