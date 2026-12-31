import { describe, expect, it } from "vitest";
import { DEFAULT_CATALOG } from "../../src/catalog.js";
import { createOpenAIProvider } from "../../src/providers/openai.js";
import type { CatalogModel } from "../../src/types.js";
import { type AdapterFixture, collect, describeAdapterContract, WEATHER } from "../helpers/adapter-contract.js";
import { sseData, sseResponse } from "../helpers/app.js";
import { openAIFormat } from "../helpers/openai-fixture.js";

const model = DEFAULT_CATALOG.find((entry) => entry.id === "gpt-6-luna") as CatalogModel;
const create: AdapterFixture["create"] = (fetchImpl) =>
  createOpenAIProvider({ apiKey: "falsa", baseUrl: "https://api.openai.com/v1", fetchImpl });

describeAdapterContract({ ...openAIFormat, name: "openai", model, create, rejects: ["stop"], ignores: [] });

describe("OpenAI: particularidades", () => {
  const provider = create(async () => new Response("{}"));
  const withUpstream = (upstreamModel: string): CatalogModel => ({ ...model, upstreamModel });

  it.each(["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.1-terra"])(
    "recusa tools em %s, que so aceita ferramentas na Responses API",
    (upstreamModel) => {
      expect(provider.unsupported(withUpstream(upstreamModel), { stream: false, tools: [WEATHER] })).toBe("tools");
      expect(provider.unsupported(withUpstream(upstreamModel), { stream: false })).toBeNull();
    },
  );

  it("aceita tools no gpt-6-sol e stop nos modelos que tem suporte", () => {
    expect(provider.unsupported(withUpstream("gpt-6-sol"), { stream: false, tools: [WEATHER] })).toBeNull();
    expect(provider.unsupported(withUpstream("gpt-5"), { stream: false, stop: ["x"] })).toBeNull();
    expect(provider.unsupported(withUpstream("gpt-6.3-astra"), { stream: false, stop: ["x"] })).toBe("stop");
  });

  it("le o primeiro pedaco com papel e chamada juntos, e cria um id quando ele falta", async () => {
    const chunk = (delta: unknown, finish_reason: string | null = null) =>
      sseData({ choices: [{ delta, finish_reason }] });
    const frames = [
      chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, function: { name: "buscar_clima" } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"cidade":"Recife"}' } }] }),
      chunk({}, "stop"),
      "data: [DONE]\n\n",
    ];
    const collected = await collect(
      create(async () => sseResponse(frames)).stream({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "oi" }],
        maxTokens: 8,
        timeoutMs: 1000,
      }),
    );
    expect(collected.toolCalls).toEqual([
      { id: expect.stringMatching(/^call_[0-9a-f]{32}$/), name: "buscar_clima", arguments: '{"cidade":"Recife"}' },
    ]);
    // O provedor disse stop, mas houve chamada.
    expect(collected.finishReason).toBe("tool_calls");
  });
});
