import type { CompletionResult, Provider, ProviderCall, StreamCall, StreamEvent } from "../types.js";
import { asRecord, extractMessage, type FetchImpl, postJson, serverOf } from "./http.js";
import { parseSseJson, postSse, StreamTally, streamError } from "./sse.js";

export function createOpenAIProvider(options: { apiKey: string; baseUrl: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "openai",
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
          // Os modelos de raciocínio da OpenAI recusam max_tokens, que está obsoleto.
          max_completion_tokens: call.maxTokens,
        },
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

/**
 * Streaming no formato da OpenAI, também usado pela Groq.
 * stream_options.include_usage pede a contagem de tokens no último pedaço.
 */
export async function* streamOpenAICompatible(options: {
  url: string;
  apiKey: string;
  provider: string;
  fetchImpl: FetchImpl;
  maxTokensField: "max_tokens" | "max_completion_tokens";
  call: StreamCall;
}): AsyncGenerator<StreamEvent> {
  const { call, provider } = options;
  const tally = new StreamTally(call.model);
  const messages = postSse({
    url: options.url,
    headers: { authorization: `Bearer ${options.apiKey}` },
    body: {
      ...call.upstreamParams,
      model: call.model,
      messages: call.messages,
      temperature: call.temperature,
      [options.maxTokensField]: call.maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    },
    timeoutMs: call.timeoutMs,
    provider,
    fetchImpl: options.fetchImpl,
    signal: call.signal,
  });
  for await (const message of messages) {
    if (message.data === "[DONE]") break;
    const chunk = asRecord(parseSseJson(provider, message.data));
    if (chunk.error) throw streamError(provider, extractMessage(chunk));
    if (typeof chunk.model === "string") tally.upstreamModel = chunk.model;
    // A Groq manda o uso em x_groq.usage. A OpenAI manda em usage.
    const usage = asRecord(chunk.usage ?? asRecord(chunk.x_groq).usage);
    if (typeof usage.prompt_tokens === "number") tally.promptTokens = usage.prompt_tokens;
    if (typeof usage.completion_tokens === "number") tally.completionTokens = usage.completion_tokens;
    const choice = asRecord(Array.isArray(chunk.choices) ? chunk.choices[0] : undefined);
    if (choice.finish_reason === "length") tally.finishReason = "length";
    const text = asRecord(choice.delta).content;
    if (typeof text === "string" && text.length > 0) yield tally.delta(text);
  }
  yield tally.done();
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
