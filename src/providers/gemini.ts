import { ProviderError } from "../errors.js";
import type {
  CatalogModel,
  ChatMessage,
  CompletionResult,
  FinishReason,
  GenerationOptions,
  Provider,
  ProviderCall,
  RequestedOptions,
  StreamCall,
  StreamEvent,
  ToolCall,
  ToolDefinition,
} from "../types.js";
import { outputChars } from "../util/tokens.js";
import { asRecord, type FetchImpl, postJson, safeJson, serverOf } from "./http.js";
import { finishWithTools, outputTokens, parseSseJson, postSse, StreamTally, streamError, toolCallId } from "./sse.js";
import { firstRejected, ignoredTemperature } from "./support.js";

/** Valor que o Google documenta para uma chamada que não veio do Gemini, como no fallback no meio da conversa. */
const SKIP_SIGNATURE = "skip_thought_signature_validator";

const BLOCKED = new Set(["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION"]);
/** O modelo errou a chamada. O provedor está de pé, então outro modelo pode responder sem abrir o disjuntor. */
const MODEL_FAILURES = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS",
  "MALFORMED_RESPONSE",
  "MISSING_THOUGHT_SIGNATURE",
]);

function toArgs(text: string): unknown {
  const value = safeJson(text || "{}");
  // O campo só aceita objeto. O texto original vai junto para o modelo entender o que errou.
  return value && typeof value === "object" && !Array.isArray(value) ? value : { INVALID_JSON: text };
}

function toCallParts(calls: ToolCall[]): Record<string, unknown>[] {
  const signatures = calls.map(({ state }) => (state?.provider === "gemini" ? state.value : undefined));
  const signed = signatures.some((signature) => signature);
  return calls.map((call, index) => ({
    functionCall: { id: call.id, name: call.name, args: toArgs(call.arguments) },
    // Em chamadas paralelas, a API só espera a assinatura na primeira.
    thoughtSignature: signed || index > 0 ? signatures[index] : SKIP_SIGNATURE,
  }));
}

/** Os resultados na ordem das chamadas. O nome da função sai da chamada, porque a mensagem só traz o id. */
function toResponseParts(calls: ToolCall[], results: ChatMessage[]): Record<string, unknown>[] {
  return calls.flatMap(({ id, name }) =>
    results
      .filter((result) => result.toolCallId === id)
      .map((result) => ({ functionResponse: { id, name, response: { output: result.content } } })),
  );
}

function toContents(messages: ChatMessage[]): Array<{ role: string; parts: Record<string, unknown>[] }> {
  return messages.flatMap((message, index) => {
    // Os resultados entram junto com a mensagem que fez as chamadas, logo abaixo.
    if (message.role === "tool") return [];
    const text = [{ text: message.content }];
    if (message.role !== "assistant") return [{ role: "user", parts: text }];
    const calls = message.toolCalls ?? [];
    if (calls.length === 0) return [{ role: "model", parts: text }];
    const model = { role: "model", parts: [...(message.content ? text : []), ...toCallParts(calls)] };
    const after = messages.slice(index + 1);
    const end = after.findIndex((next) => next.role !== "tool");
    const responses = toResponseParts(calls, end === -1 ? after : after.slice(0, end));
    return responses.length === 0 ? [model] : [model, { role: "user", parts: responses }];
  });
}

function toDeclaration(tool: ToolDefinition): Record<string, unknown> {
  return {
    name: tool.name,
    // A API marca a descrição como obrigatória.
    description: tool.description || tool.name,
    parametersJsonSchema: tool.parameters,
  };
}

function toCallingConfig({ tools, toolChoice = "auto" }: GenerationOptions): Record<string, unknown> {
  if (typeof toolChoice === "object") return { mode: "ANY", allowedFunctionNames: [toolChoice.name] };
  if (toolChoice === "none") return { mode: "NONE" };
  if (toolChoice === "required") return { mode: "ANY" };
  // Não existe strict por ferramenta. VALIDATED confere o schema de todas.
  return { mode: tools?.some((tool) => tool.strict) ? "VALIDATED" : "AUTO" };
}

/** Só os campos que o pedido trouxe, para não apagar um valor fixado em upstreamParams. */
function toGenerationConfig(temperature: number | undefined, options: GenerationOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (temperature !== undefined) out.temperature = temperature;
  if (options.topP !== undefined) out.topP = options.topP;
  if (options.stop !== undefined) out.stopSequences = options.stop;
  if (options.seed !== undefined) out.seed = options.seed;
  if (options.responseFormat?.type === "json_object") out.responseMimeType = "application/json";
  if (options.responseFormat?.type === "json_schema") {
    out.responseFormat = { text: { mimeType: "APPLICATION_JSON", schema: options.responseFormat.schema } };
  }
  return out;
}

export function toGeminiBody(
  messages: ChatMessage[],
  temperature: number | undefined,
  maxTokens: number,
  upstreamParams?: Record<string, unknown>,
  options: GenerationOptions = {},
): Record<string, unknown> {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  const contents = toContents(messages.filter((message) => message.role !== "system"));
  if (contents[0]?.role !== "user") contents.unshift({ role: "user", parts: [{ text: "." }] });
  return {
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents,
    ...(options.tools && {
      tools: [{ functionDeclarations: options.tools.map(toDeclaration) }],
      toolConfig: { functionCallingConfig: toCallingConfig(options) },
    }),
    generationConfig: { ...upstreamParams, ...toGenerationConfig(temperature, options), maxOutputTokens: maxTokens },
  };
}

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

function geminiRequest(apiKey: string, call: ProviderCall, method: "generateContent" | "streamGenerateContent") {
  const query = method === "streamGenerateContent" ? "?alt=sse" : "";
  return {
    url: `${GEMINI_BASE_URL}/v1beta/models/${encodeURIComponent(call.model)}:${method}${query}`,
    // A chave vai no cabeçalho, não na query string, para não aparecer em log de proxy.
    headers: { "x-goog-api-key": apiKey },
    body: toGeminiBody(call.messages, call.temperature, call.maxTokens, call.upstreamParams, call),
    timeoutMs: call.timeoutMs,
    provider: "gemini",
  };
}

/** Lê um GenerateContentResponse inteiro, ou os vários pedaços de um stream. */
class GeminiReader {
  private readonly calls: ToolCall[] = [];
  private looseSignature: string | undefined;
  /** Ausente enquanto o Gemini não diz que terminou. */
  finishReason: FinishReason | undefined;
  promptTokens = 0;
  completionTokens: number | undefined;

  /** Devolve o texto deste pedaço e guarda o resto. */
  read(chunk: Record<string, unknown>): string {
    this.readUsage(asRecord(chunk.usageMetadata));
    const candidate = asRecord(Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined);
    this.readFinish(candidate);
    // Um pedido bloqueado volta sem nenhum candidato.
    if (asRecord(chunk.promptFeedback).blockReason) this.finishReason = "content_filter";
    const parts = asRecord(candidate.content).parts;
    return (Array.isArray(parts) ? parts : []).map((part) => this.readPart(asRecord(part))).join("");
  }

  /**
   * As chamadas só saem no fim da resposta, porque a documentação não diz em que pedaço vem a assinatura.
   * Se ela veio numa parte sem chamada, vale para a primeira.
   */
  toolCalls(): ToolCall[] {
    const [first, ...rest] = this.calls;
    if (!first || !this.looseSignature || this.calls.some((call) => call.state)) return this.calls;
    return [{ ...first, state: { provider: "gemini", value: this.looseSignature } }, ...rest];
  }

  private readPart(part: Record<string, unknown>): string {
    const signature = typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
    if (part.functionCall) {
      const call = asRecord(part.functionCall);
      this.calls.push({
        id: toolCallId(call.id),
        name: String(call.name ?? ""),
        arguments: JSON.stringify(call.args ?? {}),
        ...(signature ? { state: { provider: "gemini", value: signature } } : {}),
      });
      return "";
    }
    if (signature) this.looseSignature = signature;
    // Uma parte com thought: true é o raciocínio do modelo, não a resposta.
    return typeof part.text === "string" && part.thought !== true ? part.text : "";
  }

  private readUsage(usage: Record<string, unknown>): void {
    if (typeof usage.promptTokenCount === "number") this.promptTokens = usage.promptTokenCount;
    // O raciocínio é cobrado como saída, mas vem numa contagem separada.
    const output = [usage.candidatesTokenCount, usage.thoughtsTokenCount].filter((count) => typeof count === "number");
    if (output.length > 0) this.completionTokens = output.reduce((sum, count) => sum + count, 0);
  }

  private readFinish(candidate: Record<string, unknown>): void {
    const reason = String(candidate.finishReason ?? "");
    if (MODEL_FAILURES.has(reason)) {
      // finishMessage fica de fora: ele pode repetir a chamada que o modelo escreveu, com dado pessoal, e a
      // mensagem do erro vai ao cliente sem passar pelos guardrails.
      throw new ProviderError(`O Gemini parou com ${reason}.`, {
        retryable: true,
        tripCircuit: false,
        statusCode: 502,
        provider: "gemini",
        usage:
          this.promptTokens > 0 || this.completionTokens !== undefined
            ? { promptTokens: this.promptTokens, completionTokens: this.completionTokens ?? 0 }
            : undefined,
      });
    }
    if (reason === "MAX_TOKENS") this.finishReason = "length";
    else if (BLOCKED.has(reason)) this.finishReason = "content_filter";
    else if (reason) this.finishReason = "stop";
  }
}

/** Com alt=sse, cada evento é um GenerateContentResponse parcial. O uso mais recente é o que vale. */
async function* streamGemini(apiKey: string, fetchImpl: FetchImpl, call: StreamCall): AsyncGenerator<StreamEvent> {
  const tally = new StreamTally(call.model);
  const reader = new GeminiReader();
  const messages = postSse({ ...geminiRequest(apiKey, call, "streamGenerateContent"), fetchImpl, signal: call.signal });
  for await (const message of messages) {
    const chunk = asRecord(parseSseJson("gemini", message.data));
    if (chunk.error) throw streamError("gemini", String(asRecord(chunk.error).message ?? ""));
    const text = reader.read(chunk);
    if (text.length > 0) yield tally.delta(text);
  }
  tally.finishReason = reader.finishReason;
  for (const toolCall of reader.toolCalls()) {
    const start = tally.toolStart(toolCall);
    yield start;
    yield tally.toolArguments(start.index, toolCall.arguments);
  }
  yield* tally.closeTools("gemini");
  tally.promptTokens = reader.promptTokens;
  tally.completionTokens = reader.completionTokens;
  yield tally.done();
}

function unsupported(model: CatalogModel, options: RequestedOptions): string | null {
  return firstRejected([
    ["top_p", options.topP !== undefined && model.acceptsTemperature === false],
    ["parallel_tool_calls", options.parallelToolCalls === false],
    // A OpenAI aceita nome começando por dígito ou hífen. O Gemini não.
    ["tools", options.tools?.some((tool) => !/^[A-Za-z_]/.test(tool.name)) ?? false],
  ]);
}

export function createGeminiProvider(options: { apiKey: string; fetchImpl: FetchImpl }): Provider {
  return {
    name: "gemini",
    server: serverOf(GEMINI_BASE_URL),
    isConfigured: () => options.apiKey.length > 0,
    unsupported,
    ignored: ignoredTemperature,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      const payload = await postJson({
        ...geminiRequest(options.apiKey, call, "generateContent"),
        fetchImpl: options.fetchImpl,
      });
      const reader = new GeminiReader();
      const content = reader.read(asRecord(payload));
      const toolCalls = reader.toolCalls();
      return {
        content,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        finishReason: finishWithTools(reader.finishReason ?? "stop", toolCalls.length > 0),
        promptTokens: reader.promptTokens,
        ...outputTokens(reader.completionTokens, outputChars(content, toolCalls)),
        provider: "gemini",
        upstreamModel: call.model,
      };
    },
    stream: (call) => streamGemini(options.apiKey, options.fetchImpl, call),
  };
}
