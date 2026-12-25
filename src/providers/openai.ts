import type { CompletionResult, Provider, ProviderCall } from "../types.js";
import { type FetchImpl, postJson, serverOf } from "./http.js";
import { openAIBody, readOpenAICompletion, streamOpenAICompatible } from "./openai-format.js";

export function createOpenAIProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "openai",
    server: serverOf(options.baseUrl),
    isConfigured: () => options.apiKey.length > 0,
    unsupported: () => null,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        url: `${options.baseUrl.replace(/\/$/, "")}/chat/completions`,
        headers: { authorization: `Bearer ${options.apiKey}` },
        // Os modelos de raciocínio da OpenAI recusam max_tokens, que está obsoleto.
        body: openAIBody(call, "max_completion_tokens"),
        timeoutMs: call.timeoutMs,
        provider: "openai",
        fetchImpl: options.fetchImpl,
      });
      return readOpenAICompletion(payload, "openai", call.model);
    },
    stream: (call) =>
      streamOpenAICompatible({
        url: `${options.baseUrl.replace(/\/$/, "")}/chat/completions`,
        apiKey: options.apiKey,
        provider: "openai",
        fetchImpl: options.fetchImpl,
        maxTokensField: "max_completion_tokens",
        call,
      }),
  };
}
