import { describe, expect, it } from "vitest";
import { DEFAULT_CATALOG } from "../../src/catalog.js";
import { createAnthropicProvider } from "../../src/providers/anthropic.js";
import type { CatalogModel, ChatMessage, ProviderCall, RequestedOptions, ToolChoice } from "../../src/types.js";
import {
  type AdapterFixture,
  CLOCK,
  collect,
  describeAdapterContract,
  type FakeReply,
  type SentMessage,
  type SentRequest,
  WEATHER,
} from "../helpers/adapter-contract.js";
import { jsonResponse, sseData, sseResponse } from "../helpers/app.js";

type Json = Record<string, unknown>;

const model = DEFAULT_CATALOG.find((entry) => entry.id === "claude-haiku-5-5") as CatalogModel;
const create: AdapterFixture["create"] = (fetchImpl) => createAnthropicProvider({ apiKey: "falsa", fetchImpl });

function stopReason(reply: FakeReply): string {
  if (reply.finish === "length") return "max_tokens";
  if (reply.finish === "content_filter") return "refusal";
  return reply.toolCalls ? "tool_use" : "end_turn";
}

/** Quadro com a linha `event:`, como na documentação. O tipo se repete dentro dos dados. */
const frame = (type: string, data: Json = {}) => `event: ${type}\n${sseData({ type, ...data })}`;

function toolFrames(index: number, id: string, name: string, pieces: string[]): string[] {
  return [
    frame("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } }),
    ...pieces.map((partial_json) =>
      frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json } }),
    ),
    frame("content_block_stop", { index }),
  ];
}

function endFrames(stop_reason: string): string[] {
  return [
    frame("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }),
    frame("message_stop"),
  ];
}

const START = frame("message_start", {
  message: { id: "msg_1", role: "assistant", model: "upstream", content: [], usage: { input_tokens: 10 } },
});

function readMessage(raw: Json): SentMessage {
  const role = raw.role as "user" | "assistant";
  if (typeof raw.content === "string") return { role, text: raw.content };
  const blocks = raw.content as Json[];
  const ofType = (type: string) => blocks.filter((block) => block.type === type);
  const texts = ofType("text");
  const calls = ofType("tool_use");
  const results = ofType("tool_result");
  return {
    role,
    ...(texts.length > 0 && { text: texts.map((block) => block.text).join("") }),
    ...(calls.length > 0 && {
      calls: calls.map((block) => ({ id: String(block.id), name: String(block.name), arguments: block.input })),
    }),
    ...(results.length > 0 && {
      results: results.map((block) => ({ id: String(block.tool_use_id), text: String(block.content ?? "") })),
    }),
  };
}

function readToolChoice(choice: Json | undefined): ToolChoice | undefined {
  if (!choice) return undefined;
  if (choice.type === "tool") return { name: String(choice.name) };
  return choice.type === "any" ? "required" : (choice.type as ToolChoice);
}

function readRequest(body: Json): SentRequest {
  const tools = body.tools as Array<{ name: string; description?: string; input_schema: Json }> | undefined;
  const choice = body.tool_choice as Json | undefined;
  const format = (body.output_config as { format?: { type: "json_schema"; schema: unknown } } | undefined)?.format;
  return {
    tools: tools?.map(({ input_schema, ...tool }) => ({ ...tool, parameters: input_schema })),
    toolChoice: readToolChoice(choice),
    parallelToolCalls: choice?.disable_parallel_tool_use === true ? false : undefined,
    topP: body.top_p as number | undefined,
    stop: body.stop_sequences as string[] | undefined,
    seed: body.seed as number | undefined,
    responseFormat: format,
    messages: (body.messages as Json[]).map(readMessage),
  };
}

describeAdapterContract({
  name: "anthropic",
  model,
  create,
  rejects: ["top_p", "seed", "response_format json_object"],

  reply: (reply) => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "upstream",
    content: [
      ...(reply.text ? [{ type: "text", text: reply.text }] : []),
      ...(reply.toolCalls ?? []).map((call) => ({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: JSON.parse(call.arguments ?? "{}"),
      })),
    ],
    stop_reason: stopReason(reply),
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  }),

  stream: (reply) => {
    const frames = [START];
    let index = 0;
    if (reply.text) {
      frames.push(
        frame("content_block_start", { index, content_block: { type: "text", text: "" } }),
        frame("ping"),
        frame("content_block_delta", { index, delta: { type: "text_delta", text: reply.text } }),
        frame("content_block_stop", { index }),
      );
      index++;
    }
    for (const call of reply.toolCalls ?? []) {
      // Nos exemplos oficiais, o primeiro fragmento é vazio.
      const pieces = call.arguments === null ? [] : ["", ...(call.arguments.match(/[\s\S]{1,5}/g) ?? [])];
      frames.push(...toolFrames(index++, call.id, call.name, pieces));
    }
    return reply.finish === "cut" ? frames : [...frames, ...endFrames(stopReason(reply))];
  },

  streamError: (message) => frame("error", { error: { type: "overloaded_error", message } }),
  readRequest,
});

describe("Anthropic: particularidades", () => {
  const provider = create(async () => jsonResponse({}));
  const call = (extra: Partial<ProviderCall>): ProviderCall => ({
    model: model.upstreamModel,
    messages: [{ role: "user", content: "oi" }],
    maxTokens: 64,
    timeoutMs: 1000,
    ...extra,
  });

  async function bodyOf(extra: Partial<ProviderCall>): Promise<Json> {
    let body: Json = {};
    await create(async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Json;
      return jsonResponse({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    }).complete(call(extra));
    return body;
  }

  const asks = (...calls: Array<[id: string, args: string]>): ChatMessage => ({
    role: "assistant",
    content: "",
    toolCalls: calls.map(([id, args]) => ({ id, name: "buscar_clima", arguments: args })),
  });

  it("junta os resultados seguidos numa mensagem so, antes do texto, e omite o conteudo vazio", async () => {
    const { messages } = await bodyOf({
      messages: [
        { role: "user", content: "clima" },
        asks(["a", "{}"], ["b", "{}"]),
        { role: "tool", toolCallId: "a", content: "22 graus" },
        { role: "tool", toolCallId: "b", content: "" },
        { role: "user", content: "e amanhã?" },
        asks(["c", "{}"]),
        { role: "tool", toolCallId: "c", content: "23 graus" },
      ],
    });
    const use = (id: string) => ({ type: "tool_use", id, name: "buscar_clima", input: {} });
    expect(messages).toEqual([
      { role: "user", content: "clima" },
      { role: "assistant", content: [use("a"), use("b")] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "a", content: "22 graus" },
          { type: "tool_result", tool_use_id: "b" },
          { type: "text", text: "e amanhã?" },
        ],
      },
      { role: "assistant", content: [use("c")] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "23 graus" }] },
    ]);
  });

  it("troca o id com caractere invalido, igual na chamada e no resultado, e sempre do mesmo jeito", async () => {
    const extra = {
      messages: [
        asks(["functions.clima:0", "{}"], ["functions.clima:1", "{}"], ["call_ok-1", "{}"]),
        { role: "tool" as const, toolCallId: "functions.clima:0", content: "22" },
        { role: "tool" as const, toolCallId: "functions.clima:1", content: "23" },
        { role: "tool" as const, toolCallId: "call_ok-1", content: "24" },
      ],
    };
    const sent = readRequest(await bodyOf(extra)).messages;
    const ids = sent.flatMap((message) => message.calls ?? []).map((item) => item.id);
    expect(ids).toEqual([
      expect.stringMatching(/^[a-zA-Z0-9_-]+$/),
      expect.stringMatching(/^[a-zA-Z0-9_-]+$/),
      "call_ok-1",
    ]);
    expect(new Set(ids).size).toBe(3);
    expect(sent.flatMap((message) => message.results ?? []).map((item) => item.id)).toEqual(ids);
    expect(readRequest(await bodyOf(extra)).messages).toEqual(sent);
  });

  it.each([
    ["JSON quebrado", '{"cidade": Recife', { INVALID_JSON: '{"cidade": Recife' }],
    ["lista", "[1]", { INVALID_JSON: "[1]" }],
    ["null", "null", { INVALID_JSON: "null" }],
    ["texto JSON", '"Recife"', { INVALID_JSON: '"Recife"' }],
    ["vazio, que e falta de argumentos", "", {}],
  ])("no historico, argumentos que nao sao objeto: %s", async (_title, args, input) => {
    const body = await bodyOf({ messages: [asks(["a", args]), { role: "tool", toolCallId: "a", content: "x" }] });
    expect(readRequest(body).messages.find((message) => message.calls)?.calls?.[0]?.arguments).toEqual(input);
  });

  it("completa o input_schema e repassa strict", async () => {
    const body = await bodyOf({ tools: [{ ...WEATHER, strict: true }, CLOCK, { name: "vazia", strict: true }] });
    expect(body.tools).toEqual([
      { name: WEATHER.name, description: WEATHER.description, input_schema: WEATHER.parameters, strict: true },
      { name: CLOCK.name, description: CLOCK.description, input_schema: { type: "object" } },
      { name: "vazia", input_schema: { type: "object", additionalProperties: false }, strict: true },
    ]);
  });

  it.each<[string, ToolChoice | undefined, Json]>([
    ["ausente", undefined, { type: "auto", disable_parallel_tool_use: true }],
    ["required", "required", { type: "any", disable_parallel_tool_use: true }],
    ["nomeada", { name: "hora_atual" }, { type: "tool", name: "hora_atual", disable_parallel_tool_use: true }],
    ["none", "none", { type: "none" }],
  ])("poe parallel_tool_calls false dentro de tool_choice: %s", async (_title, toolChoice, expected) => {
    const body = await bodyOf({ tools: [CLOCK], toolChoice, parallelToolCalls: false });
    expect(body.tool_choice).toEqual(expected);
    expect(body).not.toHaveProperty("parallel_tool_calls");
  });

  it("soma o formato ao output_config do catalogo, sem apagar o resto", async () => {
    const upstreamParams = { output_config: { effort: "low" } };
    const schema = { type: "object", properties: {}, additionalProperties: false };
    const body = await bodyOf({
      upstreamParams,
      responseFormat: { type: "json_schema", name: "saida", description: "Resumo.", schema },
    });
    expect(body.output_config).toEqual({
      effort: "low",
      format: { type: "json_schema", schema: { ...schema, description: "Resumo." } },
    });
    expect((await bodyOf({ upstreamParams })).output_config).toEqual({ effort: "low" });
  });

  it("uma recusa depois de uma chamada completa vira content_filter", async () => {
    const frames = [START, ...toolFrames(0, "toolu_1", "hora_atual", ["", "{}"]), ...endFrames("refusal")];
    const collected = await collect(create(async () => sseResponse(frames)).stream(call({ tools: [CLOCK] })));
    expect(collected.toolCalls).toEqual([{ id: "toolu_1", name: "hora_atual", arguments: "{}" }]);
    expect(collected.finishReason).toBe("content_filter");
  });

  it.each([
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["max_tokens", "length"],
    ["model_context_window_exceeded", "length"],
    ["schema_enforcement_failed", "length"],
    ["refusal", "content_filter"],
  ])("traduz o motivo de parada %s para %s, com e sem stream", async (stop_reason, expected) => {
    const whole = create(async () => jsonResponse({ content: [], stop_reason }));
    expect((await whole.complete(call({}))).finishReason).toBe(expected);
    const streamed = create(async () => sseResponse([START, ...endFrames(stop_reason)]));
    expect((await collect(streamed.stream(call({})))).finishReason).toBe(expected);
  });

  it("recusa temperature diferente de 1 so nos modelos que nao aceitam o campo", () => {
    const check = (temperature: number, acceptsTemperature?: boolean) =>
      provider.unsupported({ ...model, acceptsTemperature }, { stream: false, temperature });
    expect(check(0, false)).toBe("temperature");
    expect(check(1, false)).toBeNull();
    expect(check(0, true)).toBeNull();
    expect(check(0)).toBeNull();
  });

  it("recusa json_schema sem schema, que seria o mesmo que json_object", () => {
    const responseFormat = { type: "json_schema" as const, name: "saida" };
    expect(provider.unsupported(model, { stream: false, responseFormat })).toBe("response_format");
  });

  it.each([
    ["claude-fable-5-1", true],
    ["claude-fable-5-2", true],
    ["claude-mythos-5-1", true],
    ["claude-mythos-5-2", true],
    ["claude-opus-5-5", true],
    ["claude-opus-5-6", true],
    ["claude-sonnet-5-5", true],
    ["claude-sonnet-5-6-20261001", true],
    ["claude-haiku-5-5", false],
    ["claude-opus-5", false],
    ["claude-fable-5-20260101", false],
  ])("tool_choice que obriga a chamar, em %s: recusa = %s", (upstreamModel, rejected) => {
    const check = (toolChoice: ToolChoice) => {
      const options: RequestedOptions = { stream: false, tools: [CLOCK], toolChoice };
      return provider.unsupported({ ...model, upstreamModel }, options);
    };
    const expected = rejected ? "tool_choice" : null;
    expect(check("required")).toBe(expected);
    expect(check({ name: "hora_atual" })).toBe(expected);
    expect(check("auto")).toBeNull();
    expect(check("none")).toBeNull();
  });
});
