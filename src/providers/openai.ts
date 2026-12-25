import type { CatalogModel, CompletionResult, Provider, ProviderCall, RequestedOptions } from "../types.js";
import { type FetchImpl, postJson, serverOf } from "./http.js";
import { openAIBody, readOpenAICompletion, streamOpenAICompatible } from "./openai-format.js";
import { firstRejected } from "./support.js";

/** Modelos que só aceitam ferramentas na Responses API, que o gateway não fala. */
const TOOLS_ONLY_IN_RESPONSES = /^gpt-6(?:\.[23])?-astra|^gpt-6\.[12]-sol|^gpt-6\.1-terra/;
/** Modelos citados na especificação da OpenAI como sem suporte a stop. */
const NO_STOP = /^gpt-6\.3-astra|^gpt-6-luna|^o3|^o4-mini/;

function unsupported(model: CatalogModel, options: RequestedOptions): string | null {
  return firstRejected([
    ["tools", options.tools !== undefined && TOOLS_ONLY_IN_RESPONSES.test(model.upstreamModel)],
    ["stop", options.stop !== undefined && NO_STOP.test(model.upstreamModel)],
    ["temperature", options.temperature !== undefined && model.acceptsTemperature === false],
  ]);
}

export function createOpenAIProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "openai",
    server: serverOf(options.baseUrl),
    isConfigured: () => options.apiKey.length > 0,
    unsupported,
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
