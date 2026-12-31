import { describe, expect, it } from "vitest";
import { DEFAULT_CATALOG } from "../../src/catalog.js";
import { createDeepSeekProvider } from "../../src/providers/deepseek.js";
import type { CatalogModel, ProviderCall } from "../../src/types.js";
import { type AdapterFixture, collect, describeAdapterContract, WEATHER } from "../helpers/adapter-contract.js";
import { jsonResponse, sseData, sseResponse } from "../helpers/app.js";
import { openAIFormat } from "../helpers/openai-fixture.js";

const model = DEFAULT_CATALOG.find((entry) => entry.id === "deepseek-flash") as CatalogModel;
const create: AdapterFixture["create"] = (fetchImpl) =>
  createDeepSeekProvider({ apiKey: "falsa", baseUrl: "https://api.deepseek.com", fetchImpl });

describeAdapterContract({
  ...openAIFormat,
  name: "deepseek",
  model,
  create,
  rejects: ["response_format json_schema", "parallel_tool_calls false"],
  ignores: ["top_p", "seed"],
});

describe("DeepSeek: particularidades", () => {
  const provider = create(async () => jsonResponse({}));
  const call: ProviderCall = {
    model: model.upstreamModel,
    messages: [{ role: "user", content: "oi" }],
    tools: [WEATHER],
    maxTokens: 8,
    timeoutMs: 1000,
  };

  it("aceita temperature e o valor neutro de top_p", () => {
    expect(provider.unsupported(model, { temperature: 0.3, topP: 1, stream: false })).toBeNull();
    expect(provider.ignored(model, { temperature: 0.3, topP: 1, stream: false })).toEqual([]);
    expect(provider.ignored({ ...model, acceptsTemperature: false }, { temperature: 0.3, stream: false })).toEqual([
      "temperature",
    ]);
  });

  it("recusa ferramenta strict, que so existe na base beta", () => {
    const tools = [WEATHER, { name: "hora_atual", strict: true }];
    expect(provider.unsupported(model, { tools, stream: false })).toBe("tools");
    expect(provider.unsupported(model, { tools: [{ ...WEATHER, strict: false }], stream: false })).toBeNull();
  });

  it.each<[string, Record<string, unknown> | undefined]>([
    ["ligado", { thinking: { type: "enabled" } }],
    ["no padrao do provedor", undefined],
  ])("com raciocinio %s, recusa ferramentas e ignora temperature", (_title, upstreamParams) => {
    const reasoning = { ...model, upstreamParams };
    expect(provider.unsupported(reasoning, { tools: [WEATHER], stream: false })).toBe("tools");
    expect(provider.unsupported(reasoning, { temperature: 0.3, stream: false })).toBeNull();
    expect(provider.ignored(reasoning, { temperature: 0.3, stream: false })).toEqual(["temperature"]);
    expect(provider.ignored(reasoning, { topP: 0.5, stream: false })).toEqual(["top_p"]);
    expect(provider.unsupported(reasoning, { stream: false })).toBeNull();
  });

  it.each(["insufficient_system_resource", "aborted"])(
    "trata finish_reason %s como falha do provedor, com e sem stream",
    async (finish_reason) => {
      const usage = { prompt_tokens: 100, completion_tokens: 40 };
      const failure = {
        name: "ProviderError",
        retryable: true,
        tripCircuit: true,
        statusCode: 502,
        // O que foi gerado ate a interrupcao e cobrado, entao precisa contar na cota.
        usage: { promptTokens: 100, completionTokens: 40 },
      };
      const complete = create(async () =>
        jsonResponse({ choices: [{ message: { role: "assistant", content: "pela met" }, finish_reason }], usage }),
      ).complete(call);
      await expect(complete).rejects.toMatchObject(failure);

      const frames = [
        sseData({ choices: [{ index: 0, delta: { content: "pela met" }, finish_reason: null }] }),
        sseData({ choices: [{ index: 0, delta: {}, finish_reason }], usage }),
        "data: [DONE]\n\n",
      ];
      const streamed = collect(create(async () => sseResponse(frames)).stream(call));
      await expect(streamed).rejects.toMatchObject(failure);
    },
  );
});
