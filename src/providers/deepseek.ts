import type { CatalogModel, CompletionResult, Provider, ProviderCall, RequestedOptions } from "../types.js";
import { asRecord, type FetchImpl, postJson, serverOf } from "./http.js";
import { openAIBody, readOpenAICompletion, streamOpenAICompatible } from "./openai-format.js";
import { firstRejected, ignoredTemperature } from "./support.js";

/**
 * DeepSeek fala o formato de chat da OpenAI. A base oficial é https://api.deepseek.com,
 * sem /v1, e o caminho é /chat/completions. A barra final da base é tirada para não duplicar.
 */
export function deepseekChatUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

/**
 * O raciocínio vem ligado por padrão na DeepSeek. Com ele, `temperature` não tem efeito e uma conversa com
 * ferramentas exige devolver o `reasoning_content` de cada etapa, que o formato da OpenAI não carrega.
 */
function usesThinking(model: CatalogModel): boolean {
  return asRecord(model.upstreamParams?.thinking).type !== "disabled";
}

function unsupported(model: CatalogModel, options: RequestedOptions): string | null {
  return firstRejected([
    // strict só existe na base beta, com regras próprias para o schema.
    [
      "tools",
      options.tools !== undefined && (usesThinking(model) || options.tools.some((tool) => tool.strict === true)),
    ],
    // Sem raciocínio, a DeepSeek ignora o valor e usa 1.
    ["top_p", options.topP !== undefined && options.topP !== 1],
    ["seed", options.seed !== undefined],
    ["parallel_tool_calls", options.parallelToolCalls === false],
    ["response_format", options.responseFormat?.type === "json_schema"],
  ]);
}

export function createDeepSeekProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  const url = deepseekChatUrl(options.baseUrl);
  return {
    name: "deepseek",
    server: serverOf(url),
    isConfigured: () => options.apiKey.length > 0,
    unsupported,
    ignored: (model, requested) => ignoredTemperature(model, requested, usesThinking(model)),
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
