import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApp,
  DEMO_KEY,
  fakeUpstreams,
  geminiReply,
  jsonResponse,
  openAiReply,
  postChat,
  upstreamError,
} from "./helpers/app.js";

const question = (content: string) => ({ messages: [{ role: "user", content }] });

describe("roteamento com provedores falsos", () => {
  const apps: FastifyInstance[] = [];
  const track = (app: FastifyInstance) => {
    apps.push(app);
    return app;
  };

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function budget(app: FastifyInstance): Promise<{ spentUsd: number }> {
    const response = await app.inject({
      method: "GET",
      url: "/v1/gateway/budget",
      headers: { authorization: `Bearer ${DEMO_KEY}` },
    });
    return response.json();
  }

  it("atende pelo provedor pedido, cobra pelo uso real e cacheia", async () => {
    const upstreams = fakeUpstreams({
      openai: () => openAiReply("ola", { prompt_tokens: 1000, completion_tokens: 500 }),
    });
    const app = track(await createApp({ OPENAI_API_KEY: "chave-falsa" }, { fetchImpl: upstreams.fetchImpl }));

    const first = await postChat(app, { model: "gpt-6-luna", ...question("diga ola") });
    expect(first.statusCode).toBe(200);
    expect(first.json().gateway).toMatchObject({ provider: "openai", fellback: false, cache: "miss" });
    // 1000 tokens a 0,10 e 500 a 0,50 por milhao.
    expect(first.json().gateway.cost_usd).toBeCloseTo(0.00035, 9);
    expect((await budget(app)).spentUsd).toBeCloseTo(0.00035, 9);
    expect(upstreams.calls[0]?.headers.get("authorization")).toBe("Bearer chave-falsa");

    const second = await postChat(app, { model: "gpt-6-luna", ...question("diga ola") });
    expect(second.json().gateway.cache).toBe("exact");
    expect(upstreams.calls).toHaveLength(1);
    expect((await budget(app)).spentUsd).toBeCloseTo(0.00035, 9);
  });

  it("aceita max_completion_tokens e o papel developer, como os SDKs atuais enviam", async () => {
    const upstreams = fakeUpstreams({ openai: () => openAiReply("ok") });
    const app = track(await createApp({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl }));
    const response = await postChat(app, {
      model: "gpt-6-luna",
      max_completion_tokens: 77,
      messages: [
        { role: "developer", content: "seja breve" },
        { role: "user", content: "oi" },
      ],
    });
    expect(response.statusCode).toBe(200);
    expect(upstreams.calls[0]?.body).toMatchObject({
      max_completion_tokens: 77,
      messages: [
        { role: "system", content: "seja breve" },
        { role: "user", content: "oi" },
      ],
    });
  });

  it("passa para o proximo provedor quando o primeiro responde 503 e nao cacheia a reserva", async () => {
    const upstreams = fakeUpstreams({
      openai: () => upstreamError(503, "sobrecarga"),
      gemini: () => geminiReply("resposta da reserva"),
    });
    const app = track(
      await createApp({ OPENAI_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl }),
    );

    const response = await postChat(app, { model: "gpt-6-luna", ...question("resuma") });
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe("resposta da reserva");
    expect(response.json().gateway).toMatchObject({
      provider: "gemini",
      served_model: "gemini-3.5-flash-lite",
      fellback: true,
    });
    expect(response.json().gateway.attempts).toEqual(["gpt-6-luna:error", "gemini-3.5-flash-lite:ok"]);
    expect(response.json().model).toBe("gemini-3.5-flash-lite");

    await postChat(app, { model: "gpt-6-luna", ...question("resuma") });
    expect(upstreams.calls.filter((call) => call.upstream === "openai")).toHaveLength(2);
  });

  it("respeita x-gateway-fallback: off e devolve o orcamento reservado", async () => {
    const upstreams = fakeUpstreams({
      openai: () => upstreamError(500),
      gemini: () => geminiReply("nao devia ser chamado"),
    });
    const app = track(
      await createApp({ OPENAI_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl }),
    );

    const response = await postChat(app, { model: "gpt-6-luna", ...question("oi") }, { "x-gateway-fallback": "off" });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("providers_unavailable");
    expect(upstreams.calls.map((call) => call.upstream)).toEqual(["openai"]);
    expect((await budget(app)).spentUsd).toBe(0);
  });

  it("nao tenta outro provedor quando o primeiro recusa o pedido com 400", async () => {
    const upstreams = fakeUpstreams({
      openai: () => upstreamError(400, "max_tokens invalido"),
      gemini: () => geminiReply("x"),
    });
    const app = track(
      await createApp({ OPENAI_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl }),
    );

    const response = await postChat(app, { model: "gpt-6-luna", ...question("oi") });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("upstream_rejected");
    expect(response.json().error.message).toContain("max_tokens invalido");
    expect(upstreams.calls).toHaveLength(1);
  });

  it("segue para a reserva quando o modelo da Groq erra a chamada, mas nao num 400 comum", async () => {
    const upstreams = fakeUpstreams({
      groq: ({ body }) =>
        JSON.stringify(body.messages).includes("falha do modelo")
          ? jsonResponse({ error: { message: "chamada invalida", failed_generation: "{cidade" } }, 400)
          : upstreamError(400, "pedido invalido"),
      gemini: () => geminiReply("reserva"),
    });
    const app = track(
      await createApp(
        { GROQ_API_KEY: "a", GEMINI_API_KEY: "b", CIRCUIT_FAILURE_THRESHOLD: "1" },
        { fetchImpl: upstreams.fetchImpl },
      ),
    );

    const fallback = await postChat(app, { model: "gpt-oss-120b", ...question("falha do modelo") });
    expect(fallback.statusCode).toBe(200);
    expect(fallback.json().gateway.attempts).toEqual(["gpt-oss-120b:error", "gemini-3.5-flash-lite:ok"]);
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.json().providers.groq.circuit).toBe("closed");

    const rejected = await postChat(app, { model: "gpt-oss-120b", ...question("pedido ruim") });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe("upstream_rejected");
    expect(upstreams.calls.map((call) => call.upstream)).toEqual(["groq", "gemini", "groq"]);
  });

  it("segue para a reserva com chave invalida (401) sem abrir o disjuntor", async () => {
    const upstreams = fakeUpstreams({
      openai: () => upstreamError(401, "chave invalida"),
      gemini: () => geminiReply("ok"),
    });
    const app = track(
      await createApp(
        { OPENAI_API_KEY: "a", GEMINI_API_KEY: "b", CIRCUIT_FAILURE_THRESHOLD: "1" },
        { fetchImpl: upstreams.fetchImpl },
      ),
    );
    const response = await postChat(app, { model: "gpt-6-luna", ...question("oi") });
    expect(response.json().gateway.provider).toBe("gemini");
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.json().providers.openai.circuit).toBe("closed");
  });

  it("abre o disjuntor, pula o provedor e o fecha quando a sonda da certo", async () => {
    let now = 1_000_000;
    let openaiUp = false;
    const upstreams = fakeUpstreams({
      openai: () => (openaiUp ? openAiReply("voltou") : upstreamError(503)),
      gemini: () => geminiReply("reserva"),
    });
    const app = track(
      await createApp(
        { OPENAI_API_KEY: "a", GEMINI_API_KEY: "b", CIRCUIT_FAILURE_THRESHOLD: "2", CIRCUIT_RESET_MS: "30000" },
        { fetchImpl: upstreams.fetchImpl, clock: () => now },
      ),
    );
    const ask = (text: string) => postChat(app, { model: "gpt-6-luna", ...question(text) });
    const openaiCalls = () => upstreams.calls.filter((call) => call.upstream === "openai").length;

    await ask("um");
    await ask("dois");
    const skipped = await ask("tres");
    expect(skipped.json().gateway.attempts).toEqual(["gpt-6-luna:skipped_circuit_open", "gemini-3.5-flash-lite:ok"]);
    expect(openaiCalls()).toBe(2);

    now += 30_000;
    openaiUp = true;
    const probe = await ask("quatro");
    expect(probe.json().gateway).toMatchObject({ provider: "openai", fellback: false });
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.json().providers.openai.circuit).toBe("closed");
  });

  it("nao fica preso em half_open quando a sonda recebe 401", async () => {
    let now = 1_000_000;
    let status = 503;
    const upstreams = fakeUpstreams({
      openai: () => (status === 200 ? openAiReply("voltou") : upstreamError(status)),
      gemini: () => geminiReply("reserva"),
    });
    const app = track(
      await createApp(
        { OPENAI_API_KEY: "a", GEMINI_API_KEY: "b", CIRCUIT_FAILURE_THRESHOLD: "1", CIRCUIT_RESET_MS: "1000" },
        { fetchImpl: upstreams.fetchImpl, clock: () => now },
      ),
    );
    const ask = (text: string) => postChat(app, { model: "gpt-6-luna", ...question(text) });

    await ask("abre o circuito");
    now += 1_000;
    status = 401;
    const probe = await ask("sonda com chave invalida");
    expect(probe.json().gateway.attempts).toEqual(["gpt-6-luna:error", "gemini-3.5-flash-lite:ok"]);

    status = 200;
    const next = await ask("sonda seguinte");
    expect(next.json().gateway.provider).toBe("openai");
  });

  it("trata o estouro do tempo limite como falha do provedor", async () => {
    const upstreams = fakeUpstreams({
      openai: (call) =>
        new Promise<Response>((_resolve, reject) => {
          void call;
          setTimeout(() => reject(Object.assign(new Error("abortado"), { name: "AbortError" })), 30);
        }),
      gemini: () => geminiReply("reserva"),
    });
    const app = track(
      await createApp(
        { OPENAI_API_KEY: "a", GEMINI_API_KEY: "b", PROVIDER_TIMEOUT_MS: "10" },
        { fetchImpl: upstreams.fetchImpl },
      ),
    );
    const response = await postChat(app, { model: "gpt-6-luna", ...question("demora") });
    expect(response.json().gateway.provider).toBe("gemini");
    const stats = await app.inject({ method: "GET", url: "/v1/gateway/stats" });
    expect(stats.json().providers.openai.errors).toBe(1);
    expect(stats.json().fallbacks).toBe(1);
  });

  it("no modelo auto, pular provedor sem chave nao conta como fallback e a resposta e cacheada", async () => {
    const upstreams = fakeUpstreams({ openai: () => openAiReply("auto pela openai") });
    const app = track(await createApp({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl }));
    const first = await postChat(app, { model: "auto", ...question("oi") });
    expect(first.json().gateway).toMatchObject({ provider: "openai", requested_model: "auto", fellback: false });
    const second = await postChat(app, { model: "auto", ...question("oi") });
    expect(second.json().gateway.cache).toBe("exact");
  });

  describe("em producao", () => {
    const production = { NODE_ENV: "production", GATEWAY_KEYS: `${DEMO_KEY}:lucas:5:600` };

    it("nao usa o mock como reserva de um modelo real", async () => {
      const upstreams = fakeUpstreams({ openai: () => upstreamError(503) });
      const app = track(await createApp({ ...production, OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl }));
      const response = await postChat(app, { model: "gpt-6-luna", ...question("oi") });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe("providers_unavailable");
    });

    it("responde 503 no modelo auto sem nenhum provedor configurado", async () => {
      const app = track(await createApp(production));
      const response = await postChat(app, { model: "auto", ...question("oi") });
      expect(response.statusCode).toBe(503);
    });

    it("ainda atende o mock quando ele e pedido pelo nome, e aceita religar a reserva", async () => {
      const app = track(await createApp(production));
      expect((await postChat(app, { model: "mock", ...question("oi") })).statusCode).toBe(200);

      const lenient = track(await createApp({ ...production, MOCK_FALLBACK_ENABLED: "true" }));
      const response = await postChat(lenient, { model: "auto", ...question("oi") });
      expect(response.json().gateway.provider).toBe("mock");
    });

    it("exige chave para ler as metricas", async () => {
      const app = track(await createApp({ ...production, GATEWAY_PUBLIC_STATS: "" }));
      expect((await app.inject({ method: "GET", url: "/v1/gateway/stats" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(401);
    });
  });
});
