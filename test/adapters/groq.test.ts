import { describe, expect, it } from "vitest";
import { DEFAULT_CATALOG } from "../../src/catalog.js";
import { createGroqProvider } from "../../src/providers/groq.js";
import type { CatalogModel, ProviderCall, ResponseFormat } from "../../src/types.js";
import { type AdapterFixture, CLOCK, collect, describeAdapterContract, WEATHER } from "../helpers/adapter-contract.js";
import { jsonResponse, sseData, sseResponse, upstreamError } from "../helpers/app.js";
import { openAIFormat } from "../helpers/openai-fixture.js";

const model = DEFAULT_CATALOG.find((entry) => entry.id === "gpt-oss-120b") as CatalogModel;
const create: AdapterFixture["create"] = (fetchImpl) =>
  createGroqProvider({ apiKey: "falsa", baseUrl: "https://api.groq.com/openai/v1", fetchImpl });

describeAdapterContract({ ...openAIFormat, name: "groq", model, create, rejects: [], ignores: [] });

describe("Groq: particularidades", () => {
  const call: ProviderCall = {
    model: model.upstreamModel,
    messages: [{ role: "user", content: "oi" }],
    tools: [WEATHER, CLOCK],
    maxTokens: 8,
    timeoutMs: 1000,
  };
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    sseData({ choices: [{ delta, finish_reason }] });
  const stream = (frames: string[]) => collect(create(async () => sseResponse(frames)).stream(call));

  it("le a chamada inteira num pedaco so e o uso em x_groq.usage", async () => {
    const collected = await stream([
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_a1",
            type: "function",
            function: { name: "buscar_clima", arguments: '{"cidade":"X"}' },
          },
        ],
      }),
      sseData({
        choices: [{ delta: {}, finish_reason: "tool_calls" }],
        x_groq: { id: "req_1", usage: { prompt_tokens: 31, completion_tokens: 17 } },
      }),
      "data: [DONE]\n\n",
    ]);
    expect(collected.toolCalls).toEqual([{ id: "call_a1", name: "buscar_clima", arguments: '{"cidade":"X"}' }]);
    expect(collected.events.at(-1)).toMatchObject({
      type: "done",
      finishReason: "tool_calls",
      promptTokens: 31,
      completionTokens: 17,
    });
  });

  it("separa pelo index duas chamadas com fragmentos intercalados", async () => {
    const args = (index: number, text: string) => ({ index, function: { arguments: text } });
    const collected = await stream([
      chunk({ tool_calls: [{ index: 0, id: "call_a1", function: { name: "buscar_clima", arguments: '{"cid' } }] }),
      chunk({ tool_calls: [{ index: 1, id: "call_b2", function: { name: "hora_atual", arguments: "{" } }] }),
      chunk({ tool_calls: [args(0, 'ade":')] }),
      chunk({ tool_calls: [args(1, "}"), args(0, '"X"}')] }),
      chunk({}, "tool_calls"),
      "data: [DONE]\n\n",
    ]);
    expect(collected.toolCalls).toEqual([
      { id: "call_a1", name: "buscar_clima", arguments: '{"cidade":"X"}' },
      { id: "call_b2", name: "hora_atual", arguments: "{}" },
    ]);
  });

  it("falha com o texto de x_groq.error quando o stream e interrompido", async () => {
    const frames = [chunk({ content: "um" }), sseData({ choices: [], x_groq: { error: "motor parou" } })];
    await expect(stream(frames)).rejects.toMatchObject({
      name: "ProviderError",
      message: "O provedor groq interrompeu o stream.",
      detail: "motor parou",
      retryable: true,
      tripCircuit: true,
    });
  });

  describe.each<[string, unknown]>([
    ["objeto", { reason: "Tool call arguments are not valid JSON", attempted_arguments: "{'cidade': 'X'}" }],
    ["texto", "{'cidade': 'X'}"],
  ])("failed_generation em %s", (_title, failed_generation) => {
    const body = { error: { message: "Invalid tool call generated", failed_generation } };
    const modelFailure = {
      name: "ProviderError",
      detail: "Invalid tool call generated",
      retryable: true,
      tripCircuit: false,
    };

    it("num 400, permite a reserva sem contar para o disjuntor, com e sem stream", async () => {
      const provider = create(async () => jsonResponse(body, 400));
      await expect(provider.complete(call)).rejects.toMatchObject({ ...modelFailure, statusCode: 400 });
      await expect(collect(provider.stream(call))).rejects.toMatchObject({ ...modelFailure, statusCode: 400 });
    });

    it("no meio do stream, tambem nao conta para o disjuntor", async () => {
      await expect(stream([chunk({ role: "assistant" }), sseData(body)])).rejects.toMatchObject(modelFailure);
    });
  });

  it("um 400 comum, ou com failed_generation nulo, continua sendo erro do pedido", async () => {
    const responses = [
      () => upstreamError(400, "invalido"),
      () => jsonResponse({ error: { message: "invalido", failed_generation: null } }, 400),
    ];
    for (const respond of responses) {
      const provider = create(async () => respond());
      const rejected = {
        message: "Provedor groq respondeu HTTP 400.",
        detail: "invalido",
        retryable: false,
        tripCircuit: false,
      };
      await expect(provider.complete(call)).rejects.toMatchObject(rejected);
      await expect(collect(provider.stream(call))).rejects.toMatchObject(rejected);
    }
  });

  it("recusa json_schema com ferramentas ou com stream, e aceita json_object nos dois casos", () => {
    const provider = create(async () => jsonResponse({}));
    const schema: ResponseFormat = { type: "json_schema", name: "saida", schema: { type: "object" } };
    const object: ResponseFormat = { type: "json_object" };
    const check = (responseFormat: ResponseFormat, extra: { stream: boolean; tools?: [typeof WEATHER] }) =>
      provider.unsupported(model, { responseFormat, ...extra });

    expect(check(schema, { stream: false })).toBeNull();
    expect(check(schema, { stream: true })).toBe("response_format");
    expect(check(schema, { stream: false, tools: [WEATHER] })).toBe("response_format");
    expect(check(object, { stream: true, tools: [WEATHER] })).toBeNull();
  });

  it("ignora temperature e top_p so quando o catalogo diz que o modelo nao aceita", () => {
    const provider = create(async () => jsonResponse({}));
    const options = { stream: false, temperature: 0.2, topP: 1, seed: 7 };
    expect(provider.ignored(model, options)).toEqual([]);
    expect(provider.ignored({ ...model, acceptsTemperature: false }, options)).toEqual(["temperature", "top_p"]);
    expect(provider.ignored({ ...model, acceptsTemperature: false }, { stream: false })).toEqual([]);
    expect(provider.unsupported({ ...model, acceptsTemperature: false }, options)).toBeNull();
  });
});
