import type { CompletionResult, Provider, ProviderCall } from "../types.js";
import { asRecord, postJson, type FetchImpl } from "./http.js";

export function createOpenAIProvider(options: {
  apiKey: string;
  baseUrl: string;
  fetchImpl: FetchImpl;
}): Provider {
  return {
    name: "openai",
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
        provider: "openai",
        fetchImpl: options.fetchImpl,
      });
      return readOpenAICompletion(payload, "openai", call.model);
    },
  };
}

export function readOpenAICompletion(payload: unknown, provider: string, fallbackModel: string): CompletionResult {
  const body = asRecord(payload);
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const first = asRecord(choices[0]);
  const message = asRecord(first.message);
  const usage = asRecord(body.usage);
  const content = typeof message.content === "string" ? message.content : "";
  const finish = first.finish_reason === "length" ? "length" : "stop";
  const promptTokens = numberOr(usage.prompt_tokens, 0);
  const completionTokens = numberOr(usage.completion_tokens, Math.max(1, Math.ceil(content.length / 4)));
  return {
    content,
    finishReason: finish,
    promptTokens,
    completionTokens,
    provider,
    upstreamModel: typeof body.model === "string" ? body.model : fallbackModel,
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
