import { describe, expect, it } from "vitest";
import { DEFAULT_CATALOG } from "../../src/catalog.js";
import { createGeminiProvider } from "../../src/providers/gemini.js";
import type { CatalogModel, ChatMessage, ProviderCall, ToolCall, ToolChoice } from "../../src/types.js";
import {
  type AdapterFixture,
  CLOCK,
  collect,
  describeAdapterContract,
  type FakeReply,
  type FakeToolCall,
  type SentMessage,
  type SentRequest,
  WEATHER,
} from "../helpers/adapter-contract.js";
import { jsonResponse, sseData, sseResponse } from "../helpers/app.js";

type Json = Record<string, unknown>;

interface Part {
  text?: string;
  functionCall?: { id: string; name: string; args: unknown };
  functionResponse?: { id: string; name: string; response: { output: string } };
  thoughtSignature?: string;
}

interface Body {
  contents: Array<{ role: string; parts: Part[] }>;
  tools?: Array<{
    functionDeclarations: Array<{ name: string; description: string; parametersJsonSchema?: Json }>;
  }>;
  toolConfig?: { functionCallingConfig: { mode: string; allowedFunctionNames?: string[] } };
  generationConfig: {
    topP?: number;
    stopSequences?: string[];
    seed?: number;
    responseMimeType?: string;
    responseFormat?: { text: { mimeType: string; schema: unknown } };
  };
}

const FINISH = { natural: "STOP", length: "MAX_TOKENS", content_filter: "SAFETY", cut: undefined };
const USAGE = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 };

function callPart(call: FakeToolCall): Json {
  const args = call.arguments === null ? {} : { args: JSON.parse(call.arguments) };
  return { functionCall: { id: call.id, name: call.name, ...args } };
}

/** Um GenerateContentResponse. No stream, cada quadro é um deles. */
function response(parts: Json[], extra: Json = {}): Json {
  return { candidates: [{ content: { role: "model", parts }, index: 0, ...extra }], usageMetadata: USAGE };
}

function partsOf(reply: FakeReply): Json[] {
  return [...(reply.text ? [{ text: reply.text }] : []), ...(reply.toolCalls ?? []).map(callPart)];
}

function readMessage({ role, parts }: Body["contents"][number]): SentMessage {
  const texts = parts.flatMap((part) => (part.text === undefined ? [] : [part.text]));
  const calls = parts.flatMap(({ functionCall: call }) =>
    call ? [{ id: call.id, name: call.name, arguments: call.args }] : [],
  );
  const results = parts.flatMap(({ functionResponse: result }) =>
    result ? [{ id: result.id, text: result.response.output }] : [],
  );
  return {
    role: role === "model" ? "assistant" : "user",
    ...(texts.length > 0 && { text: texts.join("") }),
    ...(calls.length > 0 && { calls }),
    ...(results.length > 0 && { results }),
  };
}

function readToolChoice(config: { mode: string; allowedFunctionNames?: string[] }): ToolChoice {
  const [name] = config.allowedFunctionNames ?? [];
  if (name) return { name };
  if (config.mode === "ANY") return "required";
  return config.mode === "NONE" ? "none" : "auto";
}

function readRequest(raw: Json): SentRequest {
  const body = raw as unknown as Body;
  const config = body.generationConfig;
  const request: SentRequest = {
    tools: body.tools?.[0]?.functionDeclarations.map(({ parametersJsonSchema, ...tool }) => ({
      ...tool,
      ...(parametersJsonSchema && { parameters: parametersJsonSchema }),
    })),
    toolChoice: body.toolConfig && readToolChoice(body.toolConfig.functionCallingConfig),
    topP: config.topP,
    stop: config.stopSequences,
    seed: config.seed,
    messages: body.contents.map(readMessage),
  };
  if (config.responseMimeType === "application/json") request.responseFormat = { type: "json_object" };
  if (config.responseFormat?.text.mimeType === "APPLICATION_JSON") {
    request.responseFormat = { type: "json_schema", schema: config.responseFormat.text.schema };
  }
  return request;
}

const model = DEFAULT_CATALOG.find((entry) => entry.id === "gemini-3.5-flash-lite") as CatalogModel;
const create: AdapterFixture["create"] = (fetchImpl) => createGeminiProvider({ apiKey: "falsa", fetchImpl });

describeAdapterContract({
  name: "gemini",
  model,
  create,
  reply: (reply) => response(partsOf(reply), { finishReason: FINISH[reply.finish ?? "natural"] }),
  // A API não parte os argumentos: cada chamada chega inteira numa parte.
  stream: (reply) => [
    ...partsOf(reply).map((part) => sseData(response([part]))),
    sseData(response([{ text: "" }], { finishReason: FINISH[reply.finish ?? "natural"] })),
  ],
  streamError: (message) => sseData({ error: { code: 503, message, status: "UNAVAILABLE" } }),
  readRequest,
  rejects: ["top_p", "parallel_tool_calls false"],
});

describe("Gemini: particularidades", () => {
  const QUESTION: ChatMessage = { role: "user", content: "clima e hora" };
  const WEATHER_CALL: ToolCall = { id: "a1", name: "buscar_clima", arguments: '{"cidade":"Recife"}' };
  const CLOCK_CALL: ToolCall = { id: "b2", name: "hora_atual", arguments: "{}" };

  const providerCall = (extra: Partial<ProviderCall> = {}): ProviderCall => ({
    model: model.upstreamModel,
    messages: [QUESTION],
    maxTokens: 64,
    timeoutMs: 1000,
    ...extra,
  });

  async function sentBody(extra: Partial<ProviderCall>): Promise<Body> {
    let body: unknown;
    const provider = create(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return jsonResponse(response([{ text: "ok" }]));
    });
    await provider.complete(providerCall(extra));
    return body as Body;
  }

  const complete = (payload: Json) => create(async () => jsonResponse(payload)).complete(providerCall());
  const stream = (...chunks: Json[]) =>
    collect(create(async () => sseResponse(chunks.map(sseData))).stream(providerCall()));

  /** Histórico com as chamadas e os resultados na ordem pedida. */
  const history = (calls: ToolCall[], results: string[]): ChatMessage[] => [
    QUESTION,
    { role: "assistant", content: "", toolCalls: calls },
    ...results.map((id): ChatMessage => ({ role: "tool", toolCallId: id, content: `resultado ${id}` })),
  ];

  const signedParts = [
    { functionCall: { id: "a1", name: "buscar_clima", args: { cidade: "Recife" } }, thoughtSignature: "sig-1" },
    { functionCall: { id: "b2", name: "hora_atual", args: {} } },
  ];

  it("devolve a assinatura na chamada em que ela veio, com e sem stream", async () => {
    const calls = [{ ...WEATHER_CALL, signature: "sig-1" }, CLOCK_CALL];
    const whole = await complete(response(signedParts, { finishReason: "STOP" }));
    const streamed = await stream(
      ...signedParts.map((part) => response([part])),
      response([{ text: "" }], { finishReason: "STOP" }),
    );
    expect(whole.toolCalls).toEqual(calls);
    expect(streamed.toolCalls).toEqual(calls);

    const body = await sentBody({ messages: history(streamed.toolCalls, ["a1", "b2"]) });
    expect(body.contents[1]?.parts).toEqual(signedParts);
  });

  it.each([
    ["antes", 0],
    ["depois", 2],
  ])("aproveita a assinatura que veio numa parte de texto vazio, %s das chamadas", async (_title, position) => {
    const parts: Json[] = signedParts.map(({ functionCall }) => ({ functionCall }));
    parts.splice(position, 0, { text: "", thoughtSignature: "sig-solta" });
    const streamed = await stream(...parts.map((part) => response([part], { finishReason: "STOP" })));
    expect(streamed.toolCalls.map((call) => call.signature)).toEqual(["sig-solta", undefined]);
    expect(streamed.content).toBe("");
  });

  it("sem assinatura, manda o valor documentado so na primeira chamada de cada mensagem", async () => {
    const body = await sentBody({
      messages: [
        ...history([WEATHER_CALL, CLOCK_CALL], ["a1", "b2"]),
        ...history([{ ...CLOCK_CALL, id: "c3" }], ["c3"]).slice(1),
      ],
    });
    const signatures = [1, 3].map((index) => body.contents[index]?.parts.map((part) => part.thoughtSignature));
    expect(signatures).toEqual([["skip_thought_signature_validator", undefined], ["skip_thought_signature_validator"]]);
  });

  it("junta os resultados numa mensagem, na ordem das chamadas, e o texto vai em outra", async () => {
    const body = await sentBody({
      messages: [...history([WEATHER_CALL, CLOCK_CALL], ["b2", "a1"]), { role: "user", content: "e agora?" }],
    });
    expect(body.contents.slice(2)).toEqual([
      {
        role: "user",
        parts: [
          { functionResponse: { id: "a1", name: "buscar_clima", response: { output: "resultado a1" } } },
          { functionResponse: { id: "b2", name: "hora_atual", response: { output: "resultado b2" } } },
        ],
      },
      { role: "user", parts: [{ text: "e agora?" }] },
    ]);
  });

  it.each(['{"cidade": Recife', '["Recife"]', "null", '"Recife"'])(
    "poe dentro de um objeto os argumentos do historico que nao sao objeto: %s",
    async (text) => {
      const body = await sentBody({ messages: history([{ ...WEATHER_CALL, arguments: text }], ["a1"]) });
      expect(body.contents[1]?.parts[0]?.functionCall?.args).toEqual({ INVALID_JSON: text });
    },
  );

  it("usa VALIDATED no lugar de AUTO quando alguma ferramenta e strict", async () => {
    const mode = async (extra: Partial<ProviderCall>) => (await sentBody(extra)).toolConfig?.functionCallingConfig.mode;
    const tools = [WEATHER, { ...CLOCK, strict: true }];
    expect(await mode({ tools: [WEATHER] })).toBe("AUTO");
    expect(await mode({ tools })).toBe("VALIDATED");
    expect(await mode({ tools, toolChoice: "auto" })).toBe("VALIDATED");
    expect(await mode({ tools, toolChoice: "none" })).toBe("NONE");
    expect(await mode({ tools, toolChoice: "required" })).toBe("ANY");
  });

  it("omite os parametros ausentes e usa o nome quando falta a descricao", async () => {
    const body = await sentBody({ tools: [{ name: "hora_atual" }] });
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: "hora_atual", description: "hora_atual" }] }]);
  });

  it("campos ausentes do pedido nao apagam os de upstreamParams, e os presentes tem prioridade", async () => {
    const upstreamParams = { temperature: 0.3, topP: 0.9, seed: 1, thinkingConfig: { thinkingLevel: "low" } };
    const body = await sentBody({ upstreamParams, seed: 7 });
    expect(body.generationConfig).toEqual({ ...upstreamParams, seed: 7, maxOutputTokens: 64 });
  });

  it("nao mostra o raciocinio como texto, com e sem stream", async () => {
    const parts = [{ text: "deixa eu pensar", thought: true }, { text: "resposta" }];
    expect((await complete(response(parts))).content).toBe("resposta");
    expect((await stream(...parts.map((part) => response([part])))).content).toBe("resposta");
  });

  it("soma os tokens de raciocinio na saida, com e sem stream", async () => {
    const payload = {
      ...response([{ text: "ok" }]),
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 30 },
    };
    expect(await complete(payload)).toMatchObject({ promptTokens: 4, completionTokens: 32 });
    expect((await stream(payload)).events.at(-1)).toMatchObject({ promptTokens: 4, completionTokens: 32 });
  });

  it("conta o raciocinio mesmo quando ele consumiu todo o limite e nao houve resposta", async () => {
    const payload = {
      candidates: [{ finishReason: "MAX_TOKENS" }],
      usageMetadata: { promptTokenCount: 4, thoughtsTokenCount: 64 },
    };
    expect(await complete(payload)).toMatchObject({ content: "", finishReason: "length", completionTokens: 64 });
  });

  it("devolve content_filter quando o pedido foi bloqueado, com e sem stream", async () => {
    const payload = { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 4 } };
    expect(await complete(payload)).toMatchObject({ content: "", finishReason: "content_filter" });
    expect((await stream(payload)).finishReason).toBe("content_filter");
  });

  it.each(["BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION"])(
    "devolve content_filter quando parou por %s",
    async (finishReason) => {
      expect((await complete(response([], { finishReason }))).finishReason).toBe("content_filter");
    },
  );

  it.each([
    "MALFORMED_FUNCTION_CALL",
    "UNEXPECTED_TOOL_CALL",
    "TOO_MANY_TOOL_CALLS",
    "MALFORMED_RESPONSE",
    "MISSING_THOUGHT_SIGNATURE",
  ])("trata %s como falha do modelo, que tenta a reserva sem abrir o disjuntor", async (finishReason) => {
    const failure = { name: "ProviderError", retryable: true, tripCircuit: false, statusCode: 502 };
    await expect(complete(response([], { finishReason }))).rejects.toMatchObject({
      ...failure,
      message: expect.stringContaining(finishReason),
    });
    const finishMessage = "chamada invalida";
    await expect(stream(response([], { finishReason, finishMessage }))).rejects.toMatchObject({
      ...failure,
      message: `O Gemini parou com ${finishReason}.`,
    });
  });

  it("uma chamada seguida de falha do modelo nao chega ao cliente", async () => {
    const chunks = [response(signedParts), response([], { finishReason: "MALFORMED_FUNCTION_CALL" })];
    const events = create(async () => sseResponse(chunks.map(sseData))).stream(providerCall());
    // Sem nenhum evento emitido, o roteador ainda pode tentar a reserva.
    await expect(events[Symbol.asyncIterator]().next()).rejects.toMatchObject({ retryable: true });
  });

  it("cria um id quando a chamada vem sem ele", async () => {
    const payload = response([{ functionCall: { name: "hora_atual" } }], { finishReason: "STOP" });
    const expected = [{ id: expect.stringMatching(/^call_[0-9a-f]{32}$/), name: "hora_atual", arguments: "{}" }];
    expect((await complete(payload)).toolCalls).toEqual(expected);
    expect((await stream(payload)).toolCalls).toEqual(expected);
  });

  it("recusa amostragem so nos modelos que nao aceitam, e nome que nao comeca por letra ou _", () => {
    const provider = create(async () => jsonResponse({}));
    const older: CatalogModel = { ...model, acceptsTemperature: undefined };
    expect(provider.unsupported(model, { stream: false, temperature: 0 })).toBe("temperature");
    expect(provider.unsupported(older, { stream: false, temperature: 0, topP: 0.5 })).toBeNull();
    for (const name of ["1clima", "-clima"]) {
      expect(provider.unsupported(model, { stream: false, tools: [WEATHER, { name }] })).toBe("tools");
    }
    expect(provider.unsupported(model, { stream: false, tools: [{ name: "_clima" }] })).toBeNull();
  });
});
