import type {
  ChatMessage,
  CompletionResult,
  FinishReason,
  GenerationOptions,
  ProviderCall,
  StreamCall,
  StreamEvent,
  ToolCall,
} from "../types.js";
import { outputChars } from "../util/tokens.js";
import { asRecord, extractMessage, type FetchImpl, isFailedGeneration } from "./http.js";
import { finishWithTools, outputTokens, parseSseJson, postSse, StreamTally, streamError, toolCallId } from "./sse.js";

/** Formato Chat Completions, usado pela OpenAI, pela Groq e pela DeepSeek. */
export type MaxTokensField = "max_tokens" | "max_completion_tokens";

function toOpenAIMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
  if (!message.toolCalls?.length) return { role: message.role, content: message.content };
  return {
    role: "assistant",
    content: message.content || null,
    tool_calls: message.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    })),
  };
}

/** Só os campos que o pedido trouxe, para não apagar um valor fixado em upstreamParams. */
function openAIOptions(options: GenerationOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (options.tools) {
    out.tools = options.tools.map((tool) => ({ type: "function", function: tool }));
  }
  if (options.toolChoice !== undefined) {
    out.tool_choice =
      typeof options.toolChoice === "string"
        ? options.toolChoice
        : { type: "function", function: { name: options.toolChoice.name } };
  }
  if (options.parallelToolCalls !== undefined) out.parallel_tool_calls = options.parallelToolCalls;
  if (options.topP !== undefined) out.top_p = options.topP;
  if (options.stop !== undefined) out.stop = options.stop;
  if (options.seed !== undefined) out.seed = options.seed;
  if (options.responseFormat?.type === "json_object") out.response_format = { type: "json_object" };
  if (options.responseFormat?.type === "json_schema") {
    const { type, ...schema } = options.responseFormat;
    out.response_format = { type, json_schema: schema };
  }
  return out;
}

export function openAIBody(call: ProviderCall, maxTokensField: MaxTokensField): Record<string, unknown> {
  return {
    ...call.upstreamParams,
    model: call.model,
    messages: call.messages.map(toOpenAIMessage),
    temperature: call.temperature,
    [maxTokensField]: call.maxTokens,
    ...openAIOptions(call),
  };
}

/** Motivos da DeepSeek para uma geração que ela mesma interrompeu. A resposta está incompleta. */
const INTERRUPTED = new Set<unknown>(["insufficient_system_resource", "aborted"]);

function finishReason(provider: string, value: unknown, usage: Record<string, unknown>): FinishReason {
  if (INTERRUPTED.has(value)) {
    const promptTokens = numberOr(usage.prompt_tokens, 0);
    const completionTokens = numberOr(usage.completion_tokens, 0);
    const spent = promptTokens + completionTokens > 0 ? { promptTokens, completionTokens } : undefined;
    throw streamError(provider, { message: `O provedor ${provider} interrompeu a resposta: ${value}.`, usage: spent });
  }
  return value === "length" || value === "content_filter" || value === "tool_calls" ? value : "stop";
}

/**
 * Streaming no formato da OpenAI, também usado pela Groq e pela DeepSeek.
 * stream_options.include_usage pede a contagem de tokens no último pedaço.
 */
export async function* streamOpenAICompatible(options: {
  url: string;
  apiKey: string;
  provider: string;
  fetchImpl: FetchImpl;
  maxTokensField: MaxTokensField;
  call: StreamCall;
}): AsyncGenerator<StreamEvent> {
  const { call, provider } = options;
  const tally = new StreamTally(call.model);
  /** Do índice do provedor para o índice do gateway. */
  const started = new Map<unknown, number>();
  const messages = postSse({
    url: options.url,
    headers: { authorization: `Bearer ${options.apiKey}` },
    body: { ...openAIBody(call, options.maxTokensField), stream: true, stream_options: { include_usage: true } },
    timeoutMs: call.timeoutMs,
    provider,
    fetchImpl: options.fetchImpl,
    signal: call.signal,
  });
  for await (const message of messages) {
    if (message.data === "[DONE]") break;
    const chunk = asRecord(parseSseJson(provider, message.data));
    if (chunk.error) {
      throw streamError(provider, { detail: extractMessage(chunk), tripCircuit: !isFailedGeneration(chunk) });
    }
    const groq = asRecord(chunk.x_groq);
    if (groq.error && typeof groq.error === "string") throw streamError(provider, { detail: groq.error });
    if (typeof chunk.model === "string") tally.upstreamModel = chunk.model;
    // A Groq manda o uso em x_groq.usage. A OpenAI manda em usage.
    const usage = asRecord(chunk.usage ?? groq.usage);
    if (typeof usage.prompt_tokens === "number") tally.promptTokens = usage.prompt_tokens;
    if (typeof usage.completion_tokens === "number") tally.completionTokens = usage.completion_tokens;
    const choice = asRecord(Array.isArray(chunk.choices) ? chunk.choices[0] : undefined);
    if (choice.finish_reason) tally.finishReason = finishReason(provider, choice.finish_reason, usage);
    const delta = asRecord(choice.delta);
    if (typeof delta.content === "string" && delta.content.length > 0) yield tally.delta(delta.content);
    // Uma chamada pode vir inteira num pedaço ou com os argumentos em fragmentos. Quem liga as partes é o index.
    for (const item of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const part = asRecord(item);
      const fn = asRecord(part.function);
      let index = started.get(part.index);
      if (index === undefined) {
        const start = tally.toolStart({ id: part.id, name: String(fn.name ?? "") });
        index = start.index;
        started.set(part.index, index);
        yield start;
      }
      if (typeof fn.arguments === "string" && fn.arguments.length > 0) yield tally.toolArguments(index, fn.arguments);
    }
  }
  yield* tally.finish(provider);
}

function readToolCalls(value: unknown): ToolCall[] {
  return (Array.isArray(value) ? value : []).map((item) => {
    const call = asRecord(item);
    const fn = asRecord(call.function);
    return {
      id: toolCallId(call.id),
      name: String(fn.name ?? ""),
      arguments: typeof fn.arguments === "string" && fn.arguments ? fn.arguments : "{}",
    };
  });
}

export function readOpenAICompletion(payload: unknown, provider: string, fallbackModel: string): CompletionResult {
  const body = asRecord(payload);
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const first = asRecord(choices[0]);
  const message = asRecord(first.message);
  const usage = asRecord(body.usage);
  const content = typeof message.content === "string" ? message.content : "";
  const toolCalls = readToolCalls(message.tool_calls);
  const promptTokens = numberOr(usage.prompt_tokens, 0);
  return {
    content,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason: finishWithTools(finishReason(provider, first.finish_reason, usage), toolCalls.length > 0),
    promptTokens,
    ...outputTokens(usage.completion_tokens, outputChars(content, toolCalls)),
    provider,
    upstreamModel: typeof body.model === "string" ? body.model : fallbackModel,
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
