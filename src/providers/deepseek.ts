import type { CompletionResult, Provider, ProviderCall } from "../types.js";
import { type FetchImpl, postJson, serverOf } from "./http.js";
import { readOpenAICompletion, streamOpenAICompatible } from "./openai.js";

/**
 * DeepSeek fala o formato de chat da OpenAI. A base oficial é https://api.deepseek.com,
 * sem /v1, e o caminho é /chat/completions. A barra final da base é tirada para não duplicar.
 */
export function deepseekChatUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

export function createDeepSeekProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  const url = deepseekChatUrl(options.baseUrl);
  return {
    name: "deepseek",
    server: serverOf(url),
    isConfigured: () => options.apiKey.length > 0,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        url,
        headers: { authorization: `Bearer ${options.apiKey}` },
        body: {
          ...call.upstreamParams,
          model: call.model,
          messages: call.messages,
          temperature: call.temperature,
          max_tokens: call.maxTokens,
        },
        timeoutMs: call.timeoutMs,
        provider: "deepseek",
        fetchImpl: options.fetchImpl,
      });
      return readOpenAICompletion(payload, "deepseek", call.model);
    },
    stream: (call) =>
      streamOpenAICompatible({
        url,
        apiKey: options.apiKey,
        provider: "deepseek",
        fetchImpl: options.fetchImpl,
        maxTokensField: "max_tokens",
        call,
      }),
  };
}
