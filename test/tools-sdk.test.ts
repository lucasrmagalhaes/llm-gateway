import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import OpenAI from "openai";
import type { RunnableToolFunctionWithoutParse } from "openai/lib/RunnableFunction";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CATALOG } from "../src/catalog.js";
import type { AdapterFixture, FakeReply, SentRequest } from "./helpers/adapter-contract.js";
import { choppedSse } from "./helpers/adapter-contract.js";
import { anthropicFixture, sonnetFixture } from "./helpers/anthropic-fixture.js";
import { createApp, DEMO_KEY, fakeUpstreams, jsonResponse, type UpstreamName } from "./helpers/app.js";
import { geminiFixture } from "./helpers/gemini-fixture.js";
import { openAIFormat } from "./helpers/openai-fixture.js";

type Fixture = Pick<AdapterFixture, "reply" | "stream" | "readRequest">;

const PROVIDERS: Array<[upstream: UpstreamName, model: string, fixture: Fixture]> = [
  ["openai", "gpt-6-luna", openAIFormat],
  ["anthropic", "claude-sonnet-5-6", sonnetFixture],
  ["anthropic", "claude-haiku-5-5", anthropicFixture],
  ["gemini", "gemini-3.5-flash-lite", geminiFixture],
  ["groq", "gpt-oss-120b", openAIFormat],
  ["deepseek", "deepseek-flash", openAIFormat],
];

const TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "buscar_clima",
      description: "Consulta o clima de uma cidade.",
      parameters: { type: "object", properties: { cidade: { type: "string" } }, required: ["cidade"] },
    },
  },
  { type: "function", function: { name: "hora_atual" } },
];

const CALLS = [
  { id: "call_a1", name: "buscar_clima", arguments: '{"cidade":"São Paulo"}' },
  { id: "call_b2", name: "hora_atual", arguments: "{}" },
];

const EVERY_KEY = {
  OPENAI_API_KEY: "a",
  ANTHROPIC_API_KEY: "b",
  GEMINI_API_KEY: "c",
  GROQ_API_KEY: "d",
  DEEPSEEK_API_KEY: "e",
};

/**
 * O cliente é o SDK oficial da OpenAI, numa conexão HTTP de verdade com o gateway.
 * Os cinco provedores são simulados no formato de cada um. Nenhuma chamada sai da máquina.
 */
describe("ciclo de ferramenta com o SDK oficial da OpenAI", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    app?.server.closeAllConnections();
    await app?.close();
  });

  /** Provedor que pede duas ferramentas e, quando recebe os resultados, responde com texto. */
  async function start(upstream: UpstreamName, fixture: Fixture) {
    const requests: SentRequest[] = [];
    const upstreams = fakeUpstreams({
      [upstream]: (call: { body: Record<string, unknown>; url: string }) => {
        const request = fixture.readRequest(call.body);
        requests.push(request);
        const answered = request.messages.some((message) => message.results);
        const reply: FakeReply = answered ? { text: "22 graus, 10h" } : { toolCalls: CALLS };
        const streaming = call.body.stream === true || call.url.includes("streamGenerateContent");
        return streaming ? choppedSse(fixture.stream(reply), 11) : jsonResponse(fixture.reply(reply));
      },
    });
    app = await createApp(EVERY_KEY, { fetchImpl: upstreams.fetchImpl });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const client = new OpenAI({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: DEMO_KEY, maxRetries: 0 });
    return { client, requests };
  }

  function expectCycle(requests: SentRequest[]): void {
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools?.map((tool) => tool.name)).toEqual(["buscar_clima", "hora_atual"]);
    expect(requests[1]?.messages.flatMap((message) => message.calls ?? [])).toEqual([
      { id: "call_a1", name: "buscar_clima", arguments: { cidade: "São Paulo" } },
      { id: "call_b2", name: "hora_atual", arguments: {} },
    ]);
    expect(requests[1]?.messages.flatMap((message) => message.results ?? [])).toEqual([
      { id: "call_a1", text: "clima de São Paulo: 22" },
      { id: "call_b2", text: "10h" },
    ]);
  }

  describe.each(PROVIDERS)("%s, %s", (upstream, model, fixture) => {
    it("usa um modelo do catalogo padrao", () => {
      expect(DEFAULT_CATALOG.find((entry) => entry.id === model)?.provider).toBe(upstream);
    });

    it.each([false, true])("create com stream=%s", async (stream) => {
      const { client, requests } = await start(upstream, fixture);
      const messages: ChatCompletionMessageParam[] = [{ role: "user", content: "clima em São Paulo e hora" }];

      const ask = async () => {
        if (!stream) {
          const completion = await client.chat.completions.create({ model, messages, tools: TOOLS });
          return completion.choices[0];
        }
        const runner = client.chat.completions.stream({ model, messages, tools: TOOLS });
        return (await runner.finalChatCompletion()).choices[0];
      };

      const first = await ask();
      expect(first?.finish_reason).toBe("tool_calls");
      if (!first) throw new Error("sem resposta");
      messages.push(first.message);
      for (const call of first.message.tool_calls ?? []) {
        if (call.type !== "function") throw new Error("tipo inesperado");
        const args = JSON.parse(call.function.arguments) as { cidade?: string };
        const content = args.cidade ? `clima de ${args.cidade}: 22` : "10h";
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
      const last = await ask();
      expect(last).toMatchObject({ finish_reason: "stop", message: { content: "22 graus, 10h" } });
      expectCycle(requests);
    });

    it.each([false, true])("runTools com stream=%s", async (stream) => {
      const { client, requests } = await start(upstream, fixture);
      const tools: RunnableToolFunctionWithoutParse[] = [
        {
          type: "function",
          function: {
            name: "buscar_clima",
            description: "Consulta o clima.",
            parameters: { type: "object", properties: { cidade: { type: "string" } } },
            function: (args) => `clima de ${(JSON.parse(args) as { cidade: string }).cidade}: 22`,
          },
        },
        {
          type: "function",
          function: {
            name: "hora_atual",
            description: "Diz a hora.",
            parameters: { type: "object", properties: {} },
            function: () => "10h",
          },
        },
      ];
      const params = { model, messages: [{ role: "user" as const, content: "clima em São Paulo e hora" }], tools };
      const runner = stream
        ? client.chat.completions.runTools({ ...params, stream: true })
        : client.chat.completions.runTools({ ...params, stream: false });
      expect(await runner.finalContent()).toBe("22 graus, 10h");
      expectCycle(requests);
    });
  });
});
