import { z } from "zod";
import type { ChatRequest } from "../chat/handle-chat.js";
import { GatewayError } from "../errors.js";
import type { ChatMessage, ResponseFormat, ToolCall, ToolChoice, ToolDefinition } from "../types.js";

// Os outros tipos de parte são recusados antes, com um erro próprio, em rejectOtherContentTypes.
const contentPartSchema = z.object({ type: z.literal("text").optional(), text: z.string() });
const contentSchema = z.union([z.string(), z.array(contentPartSchema).min(1)]);
/** Regra da OpenAI e da Groq. Conferida aqui para o pedido servir em toda a cadeia de reserva. */
const functionNameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const jsonObjectSchema = z.record(z.string(), z.unknown());

const messageSchema = z.union([
  // "developer" é o nome novo de "system" nos clientes da OpenAI. O gateway trata os dois como system.
  z.object({ role: z.enum(["system", "developer", "user"]), content: contentSchema }),
  z.object({
    role: z.literal("assistant"),
    content: contentSchema.nullish(),
    tool_calls: z
      .array(
        z.object({
          id: z.string().min(1),
          type: z.literal("function"),
          function: z.object({ name: functionNameSchema, arguments: z.string() }),
        }),
      )
      .nullish(),
  }),
  z.object({ role: z.literal("tool"), tool_call_id: z.string().min(1), content: contentSchema }),
]);

const toolSchema = z.object({
  type: z.literal("function"),
  function: z.object({
    name: functionNameSchema,
    description: z.string().optional(),
    parameters: jsonObjectSchema.nullish(),
    strict: z.boolean().nullish(),
  }),
});

const bodySchema = z.object({
  model: z.string().min(1),
  messages: z.array(messageSchema).min(1).max(100),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().positive().max(8192).optional(),
  // Nome atual do mesmo limite nos SDKs da OpenAI. Se vierem os dois, vale max_completion_tokens.
  max_completion_tokens: z.number().int().positive().max(8192).optional(),
  stream: z.boolean().optional(),
  n: z.number().int().optional(),
  tools: z.array(toolSchema).min(1).max(128).optional(),
  tool_choice: z
    .union([
      z.enum(["auto", "none", "required"]),
      z.object({ type: z.literal("function"), function: z.object({ name: functionNameSchema }) }),
    ])
    .optional(),
  parallel_tool_calls: z.boolean().optional(),
  top_p: z.number().min(0).max(1).optional(),
  stop: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(4)]).optional(),
  seed: z.number().int().optional(),
  response_format: z
    .union([
      z.object({ type: z.enum(["text", "json_object"]) }),
      z.object({
        type: z.literal("json_schema"),
        json_schema: z.object({
          name: functionNameSchema,
          description: z.string().optional(),
          schema: jsonObjectSchema.optional(),
          strict: z.boolean().nullish(),
        }),
      }),
    ])
    .optional(),
  // Aceitos sem efeito: user não muda a resposta, e o uso de tokens já vem sempre no último pedaço do stream.
  user: z.string().optional(),
  stream_options: jsonObjectSchema.optional(),
});

/** Campos sem suporte que muitos clientes mandam com o valor padrão. Nesse valor, omitir dá no mesmo. */
const NEUTRAL: Record<string, unknown> = {
  frequency_penalty: 0,
  presence_penalty: 0,
  logprobs: false,
  store: false,
};

function badRequest(message: string, code: string): GatewayError {
  return new GatewayError(400, message, "invalid_request_error", code);
}

export function unsupportedParameter(param: string, detail = "por este gateway"): GatewayError {
  return new GatewayError(
    400,
    `O parametro ${param} nao e aceito ${detail}.`,
    "invalid_request_error",
    "unsupported_parameter",
  );
}

/** Tira os campos nulos e recusa os que o gateway não conhece, em vez de descartar em silêncio. */
function knownFields(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object") return {};
  const fields = Object.entries(body).filter(([name, value]) => value !== null && NEUTRAL[name] !== value);
  const unknown = fields.find(([name]) => !(name in bodySchema.shape));
  if (unknown) throw unsupportedParameter(unknown[0]);
  return Object.fromEntries(fields);
}

/** Tipos de ferramenta que existem na OpenAI e não têm tradução. Merecem um erro próprio, e não "corpo inválido". */
function rejectOtherToolTypes(fields: Record<string, unknown>): void {
  const typeOf = (value: unknown) => (value as { type?: unknown } | null | undefined)?.type;
  const tools = Array.isArray(fields.tools) ? fields.tools : [];
  if (tools.some((tool) => typeOf(tool) === "custom")) throw unsupportedParameter("tools do tipo custom");
  const choice = typeOf(fields.tool_choice);
  if (choice === "allowed_tools" || choice === "custom") throw unsupportedParameter(`tool_choice do tipo ${choice}`);
}

/** Imagem, áudio e arquivo não têm tradução. Responder só ao texto esconderia do cliente que o resto foi perdido. */
function rejectOtherContentTypes(fields: Record<string, unknown>): void {
  const messages: unknown[] = Array.isArray(fields.messages) ? fields.messages : [];
  for (const [index, message] of messages.entries()) {
    const content = (message as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content as Array<{ type?: unknown } | null>) {
      if (typeof part?.type === "string" && part.type !== "text") {
        throw unsupportedParameter(`messages.${index}.content do tipo ${part.type}`);
      }
    }
  }
}

function textOf(content: string | Array<{ text: string }> | null | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function toMessage(message: z.infer<typeof messageSchema>): ChatMessage {
  // O resultado da ferramenta vai como veio, inclusive vazio. Espaço nas pontas pode ser parte do dado.
  if (message.role === "tool") {
    return { role: "tool", content: textOf(message.content), toolCallId: message.tool_call_id };
  }
  const content = textOf(message.content).trim();
  if (message.role === "assistant" && message.tool_calls?.length) {
    const toolCalls: ToolCall[] = message.tool_calls.map((call) => ({
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments || "{}",
    }));
    return { role: "assistant", content, toolCalls };
  }
  if (!content) throw badRequest("Toda mensagem precisa de texto.", "empty_message");
  return { role: message.role === "developer" ? "system" : message.role, content };
}

/**
 * Cada chamada precisa de um resultado logo depois, e não há resultado sem chamada.
 * Sem esta checagem o mesmo erro seria um 400 num provedor e uma resposta vazia em outro.
 */
function assertToolHistory(messages: ChatMessage[]): void {
  let pending = new Set<string>();
  const fail = (detail: string) => badRequest(`Historico de ferramentas invalido: ${detail}.`, "invalid_tool_history");
  for (const message of messages) {
    if (message.role === "tool") {
      const id = message.toolCallId ?? "";
      if (!pending.delete(id)) throw fail(`o resultado ${id} nao responde a nenhuma chamada em aberto`);
      continue;
    }
    if (pending.size > 0) break;
    pending = new Set(message.toolCalls?.map((call) => call.id));
    if (pending.size !== (message.toolCalls?.length ?? 0)) throw fail("ha chamadas com o mesmo id");
  }
  const [missing] = pending;
  if (missing !== undefined) throw fail(`falta o resultado da chamada ${missing}`);
}

function toTools(tools: z.infer<typeof toolSchema>[] | undefined): ToolDefinition[] | undefined {
  return tools?.map(({ function: fn }) => ({
    name: fn.name,
    ...(fn.description === undefined ? {} : { description: fn.description }),
    ...(fn.parameters ? { parameters: fn.parameters } : {}),
    ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
  }));
}

function toResponseFormat(format: z.infer<typeof bodySchema>["response_format"]): ResponseFormat | undefined {
  if (!format) return undefined;
  if (format.type !== "json_schema") return format.type === "text" ? undefined : { type: "json_object" };
  const { strict, ...rest } = format.json_schema;
  return { type: "json_schema", ...rest, ...(typeof strict === "boolean" ? { strict } : {}) };
}

function assertToolOptions(tools: ToolDefinition[] | undefined, choice: ToolChoice | undefined, parallel?: boolean) {
  if (!tools) {
    if (choice === undefined && parallel !== false) return;
    throw badRequest("tool_choice e parallel_tool_calls so valem junto com tools.", "validation_error");
  }
  const names = new Set(tools.map((tool) => tool.name));
  if (names.size !== tools.length) throw badRequest("Ha ferramentas com o mesmo nome em tools.", "validation_error");
  if (typeof choice === "object" && !names.has(choice.name)) {
    throw badRequest(`tool_choice pede ${choice.name}, que nao esta em tools.`, "validation_error");
  }
}

/** Valida o corpo de POST /v1/chat/completions e passa para o vocabulário do gateway. */
export function parseChatRequest(raw: unknown): { request: ChatRequest; stream: boolean } {
  const fields = knownFields(raw);
  rejectOtherToolTypes(fields);
  rejectOtherContentTypes(fields);
  const parsed = bodySchema.safeParse(fields);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join(".");
    throw badRequest(
      `Corpo do pedido incompativel com chat completions${path ? `: confira ${path}` : ""}.`,
      "validation_error",
    );
  }
  const body = parsed.data;
  if (body.n !== undefined && body.n !== 1) throw badRequest("Apenas n=1 e aceito.", "n_unsupported");

  const messages = body.messages.map(toMessage);
  assertToolHistory(messages);
  const tools = toTools(body.tools);
  const toolChoice = typeof body.tool_choice === "object" ? { name: body.tool_choice.function.name } : body.tool_choice;
  assertToolOptions(tools, toolChoice, body.parallel_tool_calls);

  return {
    stream: body.stream ?? false,
    request: {
      model: body.model,
      messages,
      temperature: body.temperature,
      maxTokens: body.max_completion_tokens ?? body.max_tokens,
      options: {
        tools,
        toolChoice,
        parallelToolCalls: tools && body.parallel_tool_calls,
        topP: body.top_p,
        stop: typeof body.stop === "string" ? [body.stop] : body.stop,
        seed: body.seed,
        responseFormat: toResponseFormat(body.response_format),
      },
    },
  };
}
