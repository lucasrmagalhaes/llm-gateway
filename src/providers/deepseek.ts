import type { CatalogModel, CompletionResult, Provider, ProviderCall, RequestedOptions } from "../types.js";
import { type FetchImpl, postJson, serverOf } from "./http.js";
import { openAIBody, readOpenAICompletion, streamOpenAICompatible } from "./openai-format.js";
import { firstRejected, ignoredSampling } from "./support.js";

/**
 * DeepSeek fala o formato de chat da OpenAI. A base oficial é https://api.deepseek.com,
 * sem /v1, e o caminho é /chat/completions. A barra final da base é tirada para não duplicar.
 */
export function deepseekChatUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

/** Até os parâmetros de ferramenta serem conferidos na documentação da DeepSeek, todos são recusados. */
function unsupported(_model: CatalogModel, options: RequestedOptions): string | null {
  return firstRejected([
    ["tools", options.tools !== undefined],
    ["tool_choice", options.toolChoice !== undefined],
    ["parallel_tool_calls", options.parallelToolCalls === false],
    ["stop", options.stop !== undefined],
    ["response_format", options.responseFormat !== undefined],
  ]);
}

function ignored(model: CatalogModel, options: RequestedOptions): string[] {
  // A DeepSeek não tem seed. Sem raciocínio, ela usa sempre top_p 1, então pedir 1 não perde nada.
  return ignoredSampling(model, options, options.topP === 1 ? ["seed"] : ["top_p", "seed"]);
}

export function createDeepSeekProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  const url = deepseekChatUrl(options.baseUrl);
  return {
    name: "deepseek",
    server: serverOf(url),
    isConfigured: () => options.apiKey.length > 0,
    unsupported,
    ignored,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        url,
        headers: { authorization: `Bearer ${options.apiKey}` },
        body: openAIBody(call, "max_tokens"),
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
