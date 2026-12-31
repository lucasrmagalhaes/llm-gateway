import { createHash } from "node:crypto";
import type {
  CatalogModel,
  ChatMessage,
  CompletionResult,
  FinishReason,
  Provider,
  ProviderCall,
  RequestedOptions,
  StreamCall,
  StreamEvent,
  ToolCall,
  ToolChoice,
} from "../types.js";
import { outputChars } from "../util/tokens.js";
import { restoreThinking, savedThinking, ThinkingCollector, thinkingState } from "./anthropic-thinking.js";
import { asRecord, type FetchImpl, postJson, safeJson, serverOf } from "./http.js";
import { finishWithTools, outputTokens, parseSseJson, postSse, StreamTally, streamError, toolCallId } from "./sse.js";
import { firstRejected, ignoredSampling, type SamplingParameter } from "./support.js";

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content?: string };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicBlock[];
}

/** Modelos que respondem 400 a tool_choice "any" e "tool". O (?!\d) separa a versão 5-2 de uma data, como 5-2026. */
const NO_FORCED_TOOL = /^claude-(?:(?:fable|mythos)-5-[12]|(?:opus|sonnet)-5-[56])(?!\d)/;

/** Texto vazio é inválido num bloco, então some. */
function textBlocks(text: string): AnthropicBlock[] {
  return text ? [{ type: "text", text }] : [];
}

/**
 * A Anthropic só aceita letras, dígitos, "_" e "-". Um id de outro provedor pode ter mais que isso.
 * O hash dá sempre a mesma troca, então a chamada e o resultado continuam ligados.
 */
function anthropicId(id = ""): string {
  if (/^[a-zA-Z0-9_-]+$/.test(id)) return id;
  return `call_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

/** `input` precisa ser objeto. O que não for vai embrulhado, para o modelo ver o que ele mesmo escreveu. */
function toolInput(text: string): unknown {
  const parsed = safeJson(text || "{}");
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { INVALID_JSON: text };
}

/** `thinking` recebe o raciocínio guardado de cada mensagem com chamadas, para restoreThinking conferir. */
function toDialog(messages: ChatMessage[], thinking: Map<unknown, string>): AnthropicMessage[] {
  const dialog: AnthropicMessage[] = [];
  /** Blocos da mensagem de resultados ainda aberta. */
  let results: AnthropicBlock[] | undefined;
  for (const message of messages) {
    if (message.role === "tool") {
      if (!results) {
        results = [];
        dialog.push({ role: "user", content: results });
      }
      results.push({
        type: "tool_result",
        tool_use_id: anthropicId(message.toolCallId),
        ...(message.content ? { content: message.content } : {}),
      });
      continue;
    }
    if (message.role === "user" && results) {
      results.push(...textBlocks(message.content));
    } else if (message.toolCalls?.length) {
      const calls = message.toolCalls.map(
        (call): AnthropicBlock => ({
          type: "tool_use",
          id: anthropicId(call.id),
          name: call.name,
          input: toolInput(call.arguments),
        }),
      );
      const turn: AnthropicMessage = { role: "assistant", content: [...textBlocks(message.content), ...calls] };
      const saved = savedThinking(message.toolCalls);
      if (saved) thinking.set(turn, saved);
      dialog.push(turn);
    } else {
      dialog.push({ role: message.role === "assistant" ? "assistant" : "user", content: message.content });
    }
    results = undefined;
  }
  return dialog;
}

export function splitAnthropicMessages(
  messages: ChatMessage[],
  thinking: Map<unknown, string> = new Map(),
): { system: string; messages: AnthropicMessage[] } {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  const dialog = toDialog(
    messages.filter((message) => message.role !== "system"),
    thinking,
  );
  if (dialog[0]?.role !== "user") dialog.unshift({ role: "user", content: "." });
  return { system, messages: dialog };
}

function anthropicToolChoice(choice: ToolChoice): Record<string, unknown> {
  if (typeof choice === "object") return { type: "tool", name: choice.name };
  return { type: choice === "required" ? "any" : choice };
}

/** Só os campos que o pedido trouxe, para não apagar um valor fixado em upstreamParams. */
function anthropicOptions(call: ProviderCall): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (call.tools) {
    out.tools = call.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      // Em strict, todo objeto precisa declarar que não aceita outros campos, até o de uma ferramenta sem parâmetros.
      input_schema: {
        type: "object",
        ...(tool.strict && !tool.parameters ? { additionalProperties: false } : {}),
        ...tool.parameters,
      },
      strict: tool.strict,
    }));
  }
  if (call.toolChoice !== undefined) out.tool_choice = anthropicToolChoice(call.toolChoice);
  // Com "none" não há chamada para limitar, e a Anthropic não prevê o campo.
  if (call.tools && call.parallelToolCalls === false && call.toolChoice !== "none") {
    out.tool_choice = { ...anthropicToolChoice(call.toolChoice ?? "auto"), disable_parallel_tool_use: true };
  }
  if (call.stop !== undefined) out.stop_sequences = call.stop;
  if (call.responseFormat?.type === "json_schema") {
    const { description, schema } = call.responseFormat;
    out.output_config = {
      // O catálogo pode fixar outros campos aqui, como effort.
      ...asRecord(call.upstreamParams?.output_config),
      // O formato não tem campo de descrição. Dentro do schema, ela ainda chega ao modelo.
      format: { type: "json_schema", schema: { ...(description ? { description } : {}), ...schema } },
    };
  }
  return out;
}

function unsupported(model: CatalogModel, options: RequestedOptions): string | null {
  const { toolChoice, responseFormat } = options;
  const forcesTool = toolChoice === "required" || typeof toolChoice === "object";
  return firstRejected([
    // json_schema sem schema equivale a json_object, que a Anthropic não tem.
    ["response_format", responseFormat !== undefined && !("schema" in responseFormat && responseFormat.schema)],
    ["tool_choice", forcesTool && NO_FORCED_TOOL.test(model.upstreamModel)],
  ]);
}

function ignored(model: CatalogModel, options: RequestedOptions): string[] {
  // 1 é o padrão da API e o único valor que ela aceita nesses modelos, então não mandar o campo dá no mesmo.
  const requested = options.temperature === 1 ? { ...options, temperature: undefined } : options;
  // A API não tem seed. De top_p, os modelos atuais só aceitam 0.99, e o adaptador não o manda a nenhum.
  const never: SamplingParameter[] = ["top_p", "seed"];
  return ignoredSampling(
    model,
    requested,
    hasAlwaysOnThinking(model.upstreamModel) ? [...never, "temperature"] : never,
  );
}

function finishReason(value: unknown): FinishReason {
  switch (value) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
    case "model_context_window_exceeded":
    case "schema_enforcement_failed":
      return "length";
    case "refusal":
      return "content_filter";
    default:
      return "stop";
  }
}

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

/**
 * Modelos em que o thinking adaptativo fica sempre ligado (Claude Opus 5.6 e Sonnet 5.6).
 * Neles `thinking: {type: "disabled"}`, `{type: "between_tools"}` e `budget_tokens` dão 400, e
 * `temperature`, `top_p` e `top_k` podem dar 400.
 */
export function hasAlwaysOnThinking(model: string): boolean {
  return /^claude-(opus|sonnet)-5-6\b/.test(model);
}

const SAMPLING_FIELDS = ["temperature", "top_p", "top_k"] as const;

/**
 * Última barreira antes da Anthropic. Vale para qualquer origem dos campos: catálogo padrão,
 * GATEWAY_CATALOG_FILE ou temperature vinda do cliente. Nos modelos de thinking sempre ligado,
 * tira os campos de amostragem e troca qualquer thinking que não seja adaptativo por
 * `{type: "adaptive"}`, sem budget_tokens.
 */
export function sanitizeAnthropicBody(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.model !== "string" || !hasAlwaysOnThinking(body.model)) return body;
  const clean: Record<string, unknown> = { ...body };
  for (const field of SAMPLING_FIELDS) delete clean[field];
  if (clean.thinking !== undefined) {
    const thinking = asRecord(clean.thinking);
    if (thinking.type === "adaptive") {
      const { budget_tokens: _ignored, ...rest } = thinking;
      clean.thinking = rest;
    } else {
      clean.thinking = { type: "adaptive" };
    }
  }
  return clean;
}

/** O raciocínio só volta a um pedido que também raciocina. Desligado, os blocos não teriam uso. */
function usesThinking(body: Record<string, unknown>): boolean {
  return (
    hasAlwaysOnThinking(String(body.model)) || ["adaptive", "enabled"].includes(String(asRecord(body.thinking).type))
  );
}

function anthropicRequest(apiKey: string, call: ProviderCall, stream: boolean) {
  const thinking = new Map<unknown, string>();
  const split = splitAnthropicMessages(call.messages, thinking);
  // Nos modelos de thinking sempre ligado, um turno assistant no fim (prefill) dá 400. Como 400 não
  // é repetível, o erro também pararia a cadeia de fallback. Fecha o diálogo com um turno user.
  if (hasAlwaysOnThinking(call.model) && split.messages.at(-1)?.role === "assistant") {
    split.messages.push({ role: "user", content: "." });
  }
  const body = sanitizeAnthropicBody({
    ...call.upstreamParams,
    model: call.model,
    max_tokens: call.maxTokens,
    temperature: call.temperature,
    system: split.system || undefined,
    messages: split.messages,
    stream: stream || undefined,
    ...anthropicOptions(call),
  });
  const prefix = restoreThinking({ ...body, messages: split.messages }, usesThinking(body) ? thinking : new Map());
  const request = {
    url: ANTHROPIC_URL,
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body,
    timeoutMs: call.timeoutMs,
    provider: "anthropic",
  };
  return { request, prefix };
}

/**
 * Eventos da Messages API: message_start traz o uso de entrada, content_block_start abre um bloco de texto,
 * de raciocínio ou de chamada, content_block_delta traz o texto ou um fragmento dos argumentos, e
 * message_delta traz o motivo de parada e o uso de saída. Só os deltas de blocos do tipo text viram texto.
 */
async function* streamAnthropic(apiKey: string, fetchImpl: FetchImpl, call: StreamCall): AsyncGenerator<StreamEvent> {
  const tally = new StreamTally(call.model);
  /** Do índice do bloco, que conta também os de texto, para o índice da chamada no gateway. */
  const started = new Map<unknown, number>();
  const { request, prefix } = anthropicRequest(apiKey, call, true);
  const messages = postSse({ ...request, fetchImpl, signal: call.signal });
  const thinking = new ThinkingCollector();
  const blockTypes = new Map<number, string>();
  for await (const message of messages) {
    const event = asRecord(parseSseJson("anthropic", message.data));
    if (event.type === "message_start") {
      const start = asRecord(event.message);
      if (typeof start.model === "string") tally.upstreamModel = start.model;
      const usage = asRecord(start.usage);
      if (typeof usage.input_tokens === "number") tally.promptTokens = usage.input_tokens;
    } else if (event.type === "content_block_start") {
      const block = asRecord(event.content_block);
      if (typeof event.index === "number" && typeof block.type === "string") blockTypes.set(event.index, block.type);
      thinking.start(event.index, block);
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        yield tally.delta(block.text);
      } else if (block.type === "tool_use") {
        // O input que vem aqui é só um marcador. Os argumentos chegam em input_json_delta.
        // O raciocínio vem antes de tudo na resposta, então já está completo na primeira chamada.
        const state = started.size === 0 ? thinkingState(prefix, thinking.blocks()) : undefined;
        const start = tally.toolStart({ id: block.id, name: String(block.name ?? ""), state });
        started.set(event.index, start.index);
        yield start;
      }
    } else if (event.type === "content_block_delta") {
      const delta = asRecord(event.delta);
      thinking.delta(event.index, delta);
      // Sem content_block_start para o índice, vale o tipo do delta.
      const blockType = typeof event.index === "number" ? blockTypes.get(event.index) : undefined;
      const isText = blockType === undefined || blockType === "text";
      if (isText && delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        yield tally.delta(delta.text);
      }
      const index = started.get(event.index);
      if (index !== undefined && typeof delta.partial_json === "string" && delta.partial_json.length > 0) {
        yield tally.toolArguments(index, delta.partial_json);
      }
    } else if (event.type === "message_delta") {
      const reason = asRecord(event.delta).stop_reason;
      if (reason) tally.finishReason = finishReason(reason);
      const usage = asRecord(event.usage);
      if (typeof usage.output_tokens === "number") tally.completionTokens = usage.output_tokens;
    } else if (event.type === "error") {
      throw streamError("anthropic", String(asRecord(event.error).message ?? ""));
    } else if (event.type === "message_stop") {
      break;
    }
  }
  yield* tally.closeTools("anthropic");
  yield tally.done();
}

function readToolCalls(blocks: Record<string, unknown>[], prefix: string): ToolCall[] {
  const state = thinkingState(prefix, blocks);
  return blocks
    .filter((block) => block.type === "tool_use")
    .map((block, index) => ({
      id: toolCallId(block.id),
      name: String(block.name ?? ""),
      arguments: JSON.stringify(block.input ?? {}),
      ...(state && index === 0 ? { state } : {}),
    }));
}

export function createAnthropicProvider(options: { apiKey: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "anthropic",
    server: serverOf(ANTHROPIC_URL),
    isConfigured: () => options.apiKey.length > 0,
    unsupported,
    ignored,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const { request, prefix } = anthropicRequest(options.apiKey, call, false);
      const payload = await postJson({ ...request, fetchImpl: options.fetchImpl });
      const body = asRecord(payload);
      const blocks = (Array.isArray(body.content) ? body.content : []).map((block) => asRecord(block));
      // A resposta pode começar com blocos thinking. O texto vem só dos blocos do tipo text.
      const text = blocks
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .filter((part): part is string => typeof part === "string")
        .join("");
      const toolCalls = readToolCalls(blocks, prefix);
      const usage = asRecord(body.usage);
      return {
        content: text,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        finishReason: finishWithTools(finishReason(body.stop_reason), toolCalls.length > 0),
        promptTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : 0,
        ...outputTokens(usage.output_tokens, outputChars(text, toolCalls)),
        provider: "anthropic",
        upstreamModel: typeof body.model === "string" ? body.model : call.model,
      };
    },
    stream: (call) => streamAnthropic(options.apiKey, options.fetchImpl, call),
  };
}
