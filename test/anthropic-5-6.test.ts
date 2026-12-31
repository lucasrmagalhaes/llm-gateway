import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Catalog, loadCatalog } from "../src/catalog.js";
import { createAnthropicProvider, hasAlwaysOnThinking, sanitizeAnthropicBody } from "../src/providers/anthropic.js";
import type { FetchImpl } from "../src/providers/http.js";
import { effectiveMaxTokens } from "../src/routing/router.js";
import { createApp, fakeUpstreams, jsonResponse, postChat } from "./helpers/app.js";

const anthropicReply = (text = "ok") =>
  jsonResponse({
    model: "claude-sonnet-5-6",
    content: [
      // Bloco thinking com um campo text indevido: o texto tem de vir pelo tipo do bloco.
      { type: "thinking", thinking: "", signature: "sig", text: "nao e resposta" },
      { type: "text", text },
    ],
    stop_reason: "end_turn",
    usage: { input_tokens: 5, output_tokens: 30 },
  });

function catalogFile(models: unknown[]): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "catalogo-")), "catalog.json");
  writeFileSync(file, JSON.stringify(models));
  return file;
}

describe("Claude 5.6: thinking sempre ligado", () => {
  const apps: FastifyInstance[] = [];
  const track = (app: FastifyInstance) => {
    apps.push(app);
    return app;
  };
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("reconhece Opus 5.6 e Sonnet 5.6, e so eles", () => {
    expect(hasAlwaysOnThinking("claude-sonnet-5-6")).toBe(true);
    expect(hasAlwaysOnThinking("claude-opus-5-6")).toBe(true);
    expect(hasAlwaysOnThinking("claude-haiku-5-5")).toBe(false);
    expect(hasAlwaysOnThinking("claude-sonnet-5-60")).toBe(false);
  });

  it("troca thinking desligado, between_tools e budget_tokens por adaptativo e tira a amostragem", () => {
    for (const thinking of [
      { type: "disabled" },
      { type: "between_tools" },
      { type: "enabled", budget_tokens: 1024 },
      { type: "adaptive", budget_tokens: 1024 },
    ]) {
      const body = sanitizeAnthropicBody({ model: "claude-sonnet-5-6", thinking, temperature: 0, top_p: 1, top_k: 5 });
      expect(body).toEqual({ model: "claude-sonnet-5-6", thinking: { type: "adaptive" } });
    }
    const kept = sanitizeAnthropicBody({
      model: "claude-opus-5-6",
      thinking: { type: "adaptive", display: "summarized" },
    });
    expect(kept.thinking).toEqual({ type: "adaptive", display: "summarized" });
    // Fora do 5.6 nada muda: o Haiku 5.5 aceita thinking desligado.
    const haiku = { model: "claude-haiku-5-5", thinking: { type: "disabled" } };
    expect(sanitizeAnthropicBody(haiku)).toEqual(haiku);
  });

  it("le o texto pelo tipo do bloco no caminho comum", async () => {
    const fetchImpl: FetchImpl = async () => anthropicReply("resposta");
    const provider = createAnthropicProvider({ apiKey: "k", fetchImpl });
    const result = await provider.complete({
      model: "claude-sonnet-5-6",
      messages: [{ role: "user", content: "oi" }],
      maxTokens: 2048,
      timeoutMs: 1000,
    });
    expect(result.content).toBe("resposta");
  });

  it("o piso de saida so sobe o limite, nunca desce", () => {
    const sonnet = new Catalog().get("claude-sonnet-5-6");
    if (!sonnet) throw new Error("claude-sonnet-5-6 fora do catalogo");
    expect(sonnet).toMatchObject({ upstreamModel: "claude-sonnet-5-6", inputPerMillion: 2, outputPerMillion: 10 });
    expect(effectiveMaxTokens(sonnet, 256)).toBe(2048);
    expect(effectiveMaxTokens(sonnet, 4096)).toBe(4096);
    const mock = new Catalog().get("mock");
    if (!mock) throw new Error("mock fora do catalogo");
    expect(effectiveMaxTokens(mock, 256)).toBe(256);
  });

  it.each([
    ["top_p", { top_p: 0.5 }],
    ["top_k", { top_k: 3 }],
    ["thinking", { thinking: { type: "disabled" } }],
    ["output_config", { output_config: { effort: "max" } }],
    ["reasoning_effort", { reasoning_effort: "none" }],
  ])("recusa %s pedido ao 5.6 sem chamar a Anthropic", async (param, extra) => {
    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply("ok") });
    const app = track(await createApp({ ANTHROPIC_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl }));
    const response = await postChat(app, {
      model: "claude-sonnet-5-6",
      messages: [{ role: "user", content: "oi" }],
      ...extra,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("unsupported_parameter");
    expect(response.json().error.message).toContain(param);
    expect(upstreams.calls).toHaveLength(0);
  });

  it("atende o 5.6 sem a temperature pedida, e avisa", async () => {
    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply("ok") });
    const app = track(await createApp({ ANTHROPIC_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl }));
    const messages = [{ role: "user", content: "oi" }];
    const response = await postChat(app, { model: "claude-sonnet-5-6", messages, temperature: 1.5 });
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-gateway-ignored-parameters"]).toBe("temperature");
    expect(response.json().gateway.ignored_parameters).toEqual(["temperature"]);
    expect(upstreams.calls[0]?.body).not.toHaveProperty("temperature");
  });

  it("manda ao 5.6 so os campos do catalogo, com o piso de saida", async () => {
    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply("ok") });
    const app = track(await createApp({ ANTHROPIC_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl }));
    const response = await postChat(app, {
      model: "claude-sonnet-5-6",
      messages: [{ role: "user", content: "oi" }],
      max_tokens: 100,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe("ok");
    const body = upstreams.calls[0]?.body ?? {};
    expect(body).toMatchObject({
      model: "claude-sonnet-5-6",
      max_tokens: 2048,
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
    for (const field of ["temperature", "top_p", "top_k", "reasoning_effort"]) expect(body).not.toHaveProperty(field);
  });

  it("uma entrada de GATEWAY_CATALOG_FILE com thinking desligado e top_k nao chega a Anthropic assim", async () => {
    const file = catalogFile([
      {
        id: "claude-sonnet-5-6",
        provider: "anthropic",
        upstreamModel: "claude-sonnet-5-6",
        inputPerMillion: 2,
        outputPerMillion: 10,
        fallbacks: ["mock"],
        upstreamParams: { thinking: { type: "disabled" }, top_k: 1 },
      },
    ]);
    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply() });
    const app = track(
      await createApp({ ANTHROPIC_API_KEY: "a", GATEWAY_CATALOG_FILE: file }, { fetchImpl: upstreams.fetchImpl }),
    );
    const response = await postChat(app, {
      model: "claude-sonnet-5-6",
      messages: [{ role: "user", content: "oi" }],
    });
    expect(response.statusCode).toBe(200);
    const body = upstreams.calls[0]?.body ?? {};
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_k");
  });

  it("nao manda prefill de assistant ao 5.6, mas mantem no haiku", async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const fetchImpl: FetchImpl = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return anthropicReply();
    };
    const provider = createAnthropicProvider({ apiKey: "k", fetchImpl });
    const messages = [
      { role: "user" as const, content: "oi" },
      { role: "assistant" as const, content: "Comeco da resposta" },
    ];
    for (const model of ["claude-sonnet-5-6", "claude-haiku-5-5"]) {
      await provider.complete({ model, messages, maxTokens: 2048, timeoutMs: 1000 });
    }
    expect(bodies[0]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(bodies[0]?.messages.at(-2)?.content).toBe("Comeco da resposta");
    expect(bodies[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("a reserva de cota usa o piso de saida do 5.6", async () => {
    // Sem o piso, 256 tokens a US$ 10 por milhao reservariam ~US$ 0,0026 e caberiam no orcamento de US$ 0,01.
    // Com o piso de 2048 a reserva passa de US$ 0,02 e o pedido e recusado antes de chamar a Anthropic.
    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply() });
    const app = track(
      await createApp(
        { ANTHROPIC_API_KEY: "a", GATEWAY_KEYS: "sk-curta:ana:0.01:10" },
        { fetchImpl: upstreams.fetchImpl },
      ),
    );
    const response = await postChat(
      app,
      { model: "claude-sonnet-5-6", max_tokens: 256, messages: [{ role: "user", content: "oi" }] },
      { "x-gateway-fallback": "off" },
      "sk-curta",
    );
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe("budget_exceeded");
    expect(upstreams.calls).toHaveLength(0);
  });

  it.each([false, true])("sem ANTHROPIC_API_KEY o Sonnet nao entra na reserva do auto (stream: %s)", async (stream) => {
    // Sem chave, o router pula o Sonnet e quem atende e o mock. Reservar pelo piso do Sonnet
    // (~US$ 0,02) estouraria o orcamento de US$ 0,01 com um 429 falso.
    const app = track(await createApp({ GATEWAY_KEYS: "sk-curta:ana:0.01:10" }));
    const response = await postChat(
      app,
      { model: "auto", stream, messages: [{ role: "user", content: "oi" }] },
      {},
      "sk-curta",
    );
    expect(response.statusCode).toBe(200);
    if (!stream) expect(response.json().gateway.provider).toBe("mock");
  });

  it("com ANTHROPIC_API_KEY o auto continua reservando pelo Sonnet", async () => {
    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply() });
    const app = track(
      await createApp(
        { ANTHROPIC_API_KEY: "a", GATEWAY_KEYS: "sk-curta:ana:0.01:10" },
        { fetchImpl: upstreams.fetchImpl },
      ),
    );
    const response = await postChat(
      app,
      { model: "auto", messages: [{ role: "user", content: "oi" }] },
      {},
      "sk-curta",
    );
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe("budget_exceeded");
    expect(upstreams.calls).toHaveLength(0);
  });

  it("sem nenhum provedor configurado na cadeia, a reserva usa a cadeia inteira", async () => {
    // Sem fallback e sem chave, a cadeia so tem o Sonnet, que nao esta configurado.
    const app = track(await createApp({ GATEWAY_KEYS: "sk-curta:ana:0.01:10" }));
    const response = await postChat(
      app,
      { model: "claude-sonnet-5-6", messages: [{ role: "user", content: "oi" }] },
      { "x-gateway-fallback": "off" },
      "sk-curta",
    );
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe("budget_exceeded");
  });

  it("claude-haiku-5-5 segue no catalogo padrao como legado, fora do auto e do gpt-6-luna", async () => {
    const catalog = new Catalog();
    expect(catalog.get("claude-haiku-5-5")).toMatchObject({
      provider: "anthropic",
      upstreamModel: "claude-haiku-5-5",
      inputPerMillion: 0.1,
      outputPerMillion: 0.5,
      acceptsTemperature: false,
      upstreamParams: { thinking: { type: "disabled" } },
    });
    expect(catalog.get("auto")?.fallbacks).not.toContain("claude-haiku-5-5");
    expect(catalog.get("gpt-6-luna")?.fallbacks).not.toContain("claude-haiku-5-5");

    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply() });
    const app = track(await createApp({ ANTHROPIC_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl }));
    const response = await postChat(app, { model: "claude-haiku-5-5", messages: [{ role: "user", content: "oi" }] });
    expect(response.statusCode).toBe(200);
    expect(upstreams.calls[0]?.body).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: 256,
      thinking: { type: "disabled" },
    });
  });

  it("um GATEWAY_CATALOG_FILE que usa claude-haiku-5-5 como reserva continua subindo", async () => {
    const file = catalogFile([
      {
        id: "meu",
        provider: "groq",
        upstreamModel: "x",
        inputPerMillion: 1,
        outputPerMillion: 1,
        fallbacks: ["claude-haiku-5-5", "mock"],
      },
    ]);
    expect(loadCatalog(file).get("meu")?.fallbacks).toEqual(["claude-haiku-5-5", "mock"]);
    const app = track(await createApp({ GATEWAY_CATALOG_FILE: file }));
    expect(app).toBeDefined();
  });

  it("catalog.haiku.example.json reativa o haiku com thinking desligado e o poe no auto", async () => {
    const catalog = loadCatalog("catalog.haiku.example.json");
    expect(catalog.get("auto")?.fallbacks).toContain("claude-haiku-5-5");
    const upstreams = fakeUpstreams({ anthropic: () => anthropicReply() });
    const app = track(
      await createApp(
        { ANTHROPIC_API_KEY: "a", GATEWAY_CATALOG_FILE: "catalog.haiku.example.json" },
        { fetchImpl: upstreams.fetchImpl },
      ),
    );
    const response = await postChat(app, {
      model: "claude-haiku-5-5",
      messages: [{ role: "user", content: "oi" }],
    });
    expect(response.statusCode).toBe(200);
    const body = upstreams.calls[0]?.body ?? {};
    expect(body).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 256, thinking: { type: "disabled" } });
    expect(body).not.toHaveProperty("temperature");
  });
});
