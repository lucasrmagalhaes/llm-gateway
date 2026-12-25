import type { CatalogModel, CompletionResult, Provider, ProviderCall, RequestedOptions } from "../types.js";
import { type FetchImpl, postJson, serverOf } from "./http.js";
import { openAIBody, readOpenAICompletion, streamOpenAICompatible } from "./openai-format.js";
import { firstRejected } from "./support.js";

function unsupported(model: CatalogModel, options: RequestedOptions): string | null {
  return firstRejected([
    ["temperature", options.temperature !== undefined && model.acceptsTemperature === false],
    // A Groq não combina saída estruturada com ferramentas nem com streaming.
    [
      "response_format",
      options.responseFormat?.type === "json_schema" && (options.tools !== undefined || options.stream),
    ],
  ]);
}

export function createGroqProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "groq",
    server: serverOf(options.baseUrl),
    isConfigured: () => options.apiKey.length > 0,
    unsupported,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        url: `${options.baseUrl.replace(/\/$/, "")}/chat/completions`,
        headers: { authorization: `Bearer ${options.apiKey}` },
        body: openAIBody(call, "max_tokens"),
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
