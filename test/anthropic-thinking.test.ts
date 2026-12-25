import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/store/store.js";
import type { FakeReply } from "./helpers/adapter-contract.js";
import { anthropicReply, anthropicStream, type Json } from "./helpers/anthropic-fixture.js";
import { createApp, fakeUpstreams, jsonResponse, postChat, sseResponse, upstreamError } from "./helpers/app.js";
import { geminiFixture } from "./helpers/gemini-fixture.js";

const SONNET = "claude-sonnet-5-6";
const TOOLS = [{ type: "function", function: { name: "buscar_clima" } }];
const SYSTEM = { role: "system", content: "seja breve" };
const QUESTION = { role: "user", content: "clima no Recife e em Natal" };

const isThinking = (block: Json) => block.type === "thinking";
const blocksOf = (message: Json) => (Array.isArray(message.content) ? (message.content as Json[]) : []);
const thinkingOf = (body: Json) => (body.messages as Json[]).flatMap(blocksOf).filter(isThinking);

/**
 * Anthropic simulada com a conferência que a documentação descreve para o 5.6: a assinatura registra system,
 * tools, as mensagens anteriores e o bloco de raciocínio anterior. Se algo mudou, a resposta é 400.
 * Ela pede uma ferramenta por etapa, até `steps`, e depois responde com texto.
 */
function strictAnthropic(steps: number, text = "um momento") {
  const bodies: Json[] = [];
  const signature = (body: Json, messages: Json[], previous: unknown) => {
    const content = messages.map((message) => ({
      role: message.role,
      content: Array.isArray(message.content)
        ? blocksOf(message).filter((block) => !isThinking(block))
        : message.content,
    }));
    return `sig:${Buffer.from(JSON.stringify([body.system, body.tools, content, previous])).toString("base64")}`;
  };
  const handler = ({ body }: { body: Json }) => {
    bodies.push(body);
    const messages = body.messages as Json[];
    let previous: unknown;
    for (const [index, message] of messages.entries()) {
      for (const block of blocksOf(message).filter(isThinking)) {
        if (block.signature !== signature(body, messages.slice(0, index), previous)) {
          return upstreamError(400, "thinking block is bound to a different conversation");
        }
        previous = block.signature;
      }
    }
    const step = messages.flatMap(blocksOf).filter((block) => block.type === "tool_result").length;
    const reply: FakeReply =
      step < steps
        ? { text, toolCalls: [{ id: `toolu_${step}`, name: "buscar_clima", arguments: '{"cidade":"Recife"}' }] }
        : { text: "29 graus" };
    const thinking = [
      { type: "thinking", thinking: "raciocinio secreto", signature: signature(body, messages, previous) },
    ];
    return body.stream ? sseResponse(anthropicStream(reply, thinking)) : jsonResponse(anthropicReply(reply, thinking));
  };
  return { bodies, handler };
}

const assistant = (id: string, content: string | null = "um momento", args = '{"cidade":"Recife"}') => ({
  role: "assistant",
  content,
  tool_calls: [{ id, type: "function", function: { name: "buscar_clima", arguments: args } }],
});
const result = (id: string) => ({ role: "tool", tool_call_id: id, content: "29" });
const ask = (messages: unknown[], extra: Json = {}) => ({ model: SONNET, tools: TOOLS, messages, ...extra });

describe("raciocinio do Sonnet 5.6 entre chamadas de ferramenta", () => {
  const apps: FastifyInstance[] = [];
  const start = async (...args: Parameters<typeof createApp>) => {
    const app = await createApp(...args);
    apps.push(app);
    return app;
  };
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });
  const FIRST = [SYSTEM, QUESTION];
  const SECOND = [...FIRST, assistant("toolu_0"), result("toolu_0")];
  const THIRD = [...SECOND, assistant("toolu_1"), result("toolu_1")];

  it.each([false, true])("volta inteiro em cada etapa, sem passar pelo cliente, stream=%s", async (stream) => {
    const { bodies, handler } = strictAnthropic(2);
    const app = await start({ ANTHROPIC_API_KEY: "a" }, { fetchImpl: fakeUpstreams({ anthropic: handler }).fetchImpl });
    for (const messages of [FIRST, SECOND, THIRD]) {
      const response = await postChat(app, ask(messages, { stream }), { "x-gateway-fallback": "off" });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain("raciocinio secreto");
      expect(response.body).not.toContain("sig:");
    }
    expect(bodies.map((body) => thinkingOf(body).length)).toEqual([0, 1, 2]);
    // O raciocínio abre a mensagem, antes do texto e da chamada.
    const messages = (bodies[1]?.messages ?? []) as Json[];
    expect(blocksOf(messages[1] ?? {}).map((block) => block.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(thinkingOf(bodies[1] ?? {})[0]?.thinking).toBe("raciocinio secreto");
  });

  it.each<[string, Json]>([
    ["o system", { messages: [{ role: "system", content: "outra data" }, ...SECOND.slice(1)] }],
    ["uma ferramenta", { tools: [{ type: "function", function: { name: "buscar_clima", description: "nova" } }] }],
    ["uma mensagem anterior", { messages: [SYSTEM, { role: "user", content: "outra" }, ...SECOND.slice(2)] }],
  ])("fica de fora quando o cliente muda %s, porque voltar daria 400", async (_title, change) => {
    const { bodies, handler } = strictAnthropic(1);
    const app = await start({ ANTHROPIC_API_KEY: "a" }, { fetchImpl: fakeUpstreams({ anthropic: handler }).fetchImpl });
    await postChat(app, ask(FIRST));
    const response = await postChat(app, ask(SECOND, change));
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe("29 graus");
    expect(thinkingOf(bodies[1] ?? {})).toEqual([]);
  });

  it("se o primeiro raciocinio venceu, os seguintes tambem ficam de fora", async () => {
    const store = new MemoryStore();
    const { bodies, handler } = strictAnthropic(2);
    const app = await start(
      { ANTHROPIC_API_KEY: "a" },
      { fetchImpl: fakeUpstreams({ anthropic: handler }).fetchImpl, store },
    );
    await postChat(app, ask(FIRST));
    await postChat(app, ask(SECOND));
    const [first] = (await store.keys("toolstate:")).filter((key) => key.includes("toolu_0"));
    await store.set(String(first), "texto que nao e JSON", 60);
    const response = await postChat(app, ask(THIRD));
    expect(response.statusCode).toBe(200);
    expect(thinkingOf(bodies[2] ?? {})).toEqual([]);
  });

  it("continua valido quando a redacao troca o texto e os argumentos da mensagem", async () => {
    const { bodies, handler } = strictAnthropic(2, "escrevi para ana@example.com");
    const app = await start(
      { ANTHROPIC_API_KEY: "a", GUARDRAIL_MODE: "redact" },
      { fetchImpl: fakeUpstreams({ anthropic: handler }).fetchImpl },
    );
    const first = await postChat(app, ask(FIRST));
    const message = first.json().choices[0].message;
    expect(message.content).toBe("escrevi para [email]");
    const second = [...FIRST, message, result("toolu_0")];
    const next = await postChat(app, ask(second));
    await postChat(app, ask([...second, next.json().choices[0].message, result("toolu_1")]));
    expect(bodies.map((body) => thinkingOf(body).length)).toEqual([0, 1, 2]);
  });

  it("nao vale para outro cliente", async () => {
    const { bodies, handler } = strictAnthropic(1);
    const app = await start(
      { ANTHROPIC_API_KEY: "a", GATEWAY_KEYS: "sk-a:ana:5:60,sk-b:bia:5:60" },
      { fetchImpl: fakeUpstreams({ anthropic: handler }).fetchImpl },
    );
    await postChat(app, ask(FIRST), {}, "sk-a");
    await postChat(app, ask(SECOND), {}, "sk-b");
    expect(thinkingOf(bodies[1] ?? {})).toEqual([]);
  });

  it("nao vai para outro provedor, nem a assinatura do Gemini vem para a Anthropic", async () => {
    const { bodies, handler } = strictAnthropic(1);
    let anthropicDown = false;
    const signed = geminiFixture.reply({
      toolCalls: [{ id: "g1", name: "buscar_clima", arguments: '{"cidade":"Recife"}' }],
    }) as { candidates: Array<{ content: { parts: Json[] } }> };
    const call = signed.candidates[0]?.content.parts.find((part) => part.functionCall) as Json;
    call.thoughtSignature = "sig-gemini";
    const upstreams = fakeUpstreams({
      anthropic: (request) => (anthropicDown ? upstreamError(503) : handler(request)),
      gemini: ({ body }) =>
        jsonResponse(JSON.stringify(body).includes("functionResponse") ? geminiFixture.reply({ text: "ok" }) : signed),
    });
    const app = await start({ ANTHROPIC_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl });

    await postChat(app, ask(FIRST));
    anthropicDown = true;
    const moved = await postChat(app, ask(SECOND));
    expect(moved.json().gateway).toMatchObject({ provider: "gemini", fellback: true });
    const toGemini = JSON.stringify(upstreams.calls.at(-1)?.body);
    expect(toGemini).toContain("skip_thought_signature_validator");
    expect(toGemini).not.toContain("raciocinio secreto");

    anthropicDown = false;
    await postChat(app, ask(FIRST, { model: "gemini-3.5-flash-lite" }));
    const back = await postChat(app, ask([...FIRST, assistant("g1", null), result("g1")]));
    expect(back.json().gateway).toMatchObject({ provider: "anthropic", fellback: false });
    expect(JSON.stringify(bodies.at(-1))).not.toContain("sig-gemini");
  });
});
