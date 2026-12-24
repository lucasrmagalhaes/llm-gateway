import type { CompletionResult, Provider, ProviderCall } from "../types.js";
import { type FetchImpl, postJson, serverOf } from "./http.js";
import { readOpenAICompletion, streamOpenAICompatible } from "./openai.js";

export function createGroqProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "groq",
    server: serverOf(options.baseUrl),
    isConfigured: () => options.apiKey.length > 0,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        url: `${options.baseUrl.replace(/\/$/, "")}/chat/completions`,
        headers: { authorization: `Bearer ${options.apiKey}` },
        body: {
          ...call.upstreamParams,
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
    stream: (call) =>
      streamOpenAICompatible({
        url: `${options.baseUrl.replace(/\/$/, "")}/chat/completions`,
        apiKey: options.apiKey,
        provider: "groq",
        fetchImpl: options.fetchImpl,
        maxTokensField: "max_tokens",
        call,
      }),
  };
}
