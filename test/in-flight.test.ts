import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApp,
  DEMO_KEY,
  jsonResponse,
  parseStream,
  postChat,
  sseData,
  sseResponse,
  upstreamError,
} from "./helpers/app.js";
import { openAIFormat } from "./helpers/openai-fixture.js";

type Json = Record<string, unknown>;

const ENV = { OPENAI_API_KEY: "a", GATEWAY_KEYS: "sk-a:ana:5:60,sk-b:bia:5:60" };
const ask = (extra: Json = {}) => ({ model: "gpt-6-luna", messages: [{ role: "user", content: "oi" }], ...extra });

/** Espera o servidor processar o que já chegou, para o segundo pedido encontrar o primeiro em andamento. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** OpenAI simulada que só responde quando o teste manda. */
function heldUpstream(answer: (stream: boolean) => Response) {
  const calls: Array<{ signal?: AbortSignal | null }> = [];
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ signal: init?.signal });
    await Promise.race([
      gate,
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("abortado")))),
    ]);
    // No Gemini, o streaming é pedido pelo endereço.
    const stream = (JSON.parse(String(init?.body)) as Json).stream === true;
    return answer(stream || String(input).includes("streamGenerateContent"));
  };
  return { calls, open, fetchImpl };
}

const greeting = (stream: boolean) =>
  stream ? sseResponse(openAIFormat.stream({ text: "ola" })) : jsonResponse(openAIFormat.reply({ text: "ola" }));

describe("pedidos identicos em voo", () => {
  const apps: FastifyInstance[] = [];
  const start = async (...args: Parameters<typeof createApp>) => {
    const app = await createApp(...args);
    apps.push(app);
    return app;
  };
  afterEach(async () => {
    for (const app of apps) app.server.closeAllConnections();
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });
  const get = async (app: FastifyInstance, url: string, key = "sk-a") =>
    (await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${key}` } })).json();

  it.each([false, true])("tres pedidos iguais fazem uma chamada e pagam uma vez, stream=%s", async (stream) => {
    const upstream = heldUpstream(greeting);
    const app = await start(ENV, { fetchImpl: upstream.fetchImpl });
    const pending = [1, 2, 3].map(() => postChat(app, ask({ stream }), {}, "sk-a"));
    await settle();
    upstream.open();
    const responses = await Promise.all(pending);

    expect(upstream.calls).toHaveLength(1);
    expect(responses.map((response) => response.headers["x-gateway-cache"]).sort()).toEqual([
      "coalesced",
      "coalesced",
      "miss",
    ]);
    const bodies = responses.map((response) => (stream ? parseStream(response.body) : response.json()));
    const texts = bodies.map((body) => (stream ? body.content : body.choices[0].message.content));
    expect(texts).toEqual(["ola", "ola", "ola"]);
    const ids = bodies.map((body) => (stream ? body.last.id : body.id));
    expect(new Set(ids).size).toBe(3);

    const paid = bodies.find((body) => body.gateway.cache === "miss").gateway.cost_usd;
    expect(paid).toBeGreaterThan(0);
    for (const { gateway } of bodies.filter((body) => body.gateway.cache === "coalesced")) {
      expect(gateway).toMatchObject({ cost_usd: 0, cost_saved_usd: paid, attempts: ["gpt-6-luna:ok"] });
    }
    expect((await get(app, "/v1/gateway/budget")).spentUsd).toBeCloseTo(paid, 9);
    const stats = await get(app, "/v1/gateway/stats");
    expect(stats).toMatchObject({ requests: 3, errors: 0, cache: { misses: 1, coalesced: 2, exactHits: 0 } });
    expect(stats.providers.openai).toMatchObject({ upstreamCalls: 1, cacheServes: 2 });

    const later = await postChat(app, ask({ stream }), {}, "sk-a");
    expect(later.headers["x-gateway-cache"]).toBe("exact");
  });

  it.each([false, true])("cobra uma vez a falha que gastou tokens, stream=%s", async (stream) => {
    const failed = {
      candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400 },
    };
    const upstream = heldUpstream((streaming) => (streaming ? sseResponse([sseData(failed)]) : jsonResponse(failed)));
    const env = { GEMINI_API_KEY: "a", GATEWAY_KEYS: ENV.GATEWAY_KEYS, MOCK_FALLBACK_ENABLED: "false" };
    const app = await start(env, { fetchImpl: upstream.fetchImpl });
    const pending = [1, 2].map(() => postChat(app, ask({ model: "gemini-3.5-flash-lite", stream }), {}, "sk-a"));
    await settle();
    upstream.open();
    expect((await Promise.all(pending)).map((response) => response.statusCode)).toEqual([503, 503]);
    expect(upstream.calls).toHaveLength(1);
    expect((await get(app, "/v1/gateway/budget")).spentUsd).toBeCloseTo(0.0013, 9);
    expect((await get(app, "/v1/gateway/stats")).cost.usd).toBeCloseTo(0.0013, 9);
  });

  it.each([false, true])("quem pega carona tambem recebe o aviso de parametro ignorado, stream=%s", async (stream) => {
    const reply = { candidates: [{ content: { parts: [{ text: "ola" }] }, finishReason: "STOP" }] };
    const upstream = heldUpstream((streaming) => (streaming ? sseResponse([sseData(reply)]) : jsonResponse(reply)));
    const app = await start({ GEMINI_API_KEY: "a" }, { fetchImpl: upstream.fetchImpl });
    const body = ask({ model: "gemini-3.5-flash-lite", temperature: 0.2, stream });
    const pending = [postChat(app, body), postChat(app, body)];
    await settle();
    upstream.open();
    const responses = await Promise.all(pending);
    expect(upstream.calls).toHaveLength(1);
    for (const response of responses) {
      expect(response.headers["x-gateway-ignored-parameters"]).toBe("temperature");
      const { gateway } = stream ? parseStream(response.body) : response.json();
      if (stream) expect(parseStream(response.body).content).toBe("ola");
      expect(gateway.ignored_parameters).toEqual(["temperature"]);
    }
  });

  it.each([false, true])("clientes diferentes nunca dividem a chamada, stream=%s", async (stream) => {
    const upstream = heldUpstream(greeting);
    const app = await start(ENV, { fetchImpl: upstream.fetchImpl });
    const pending = ["sk-a", "sk-b"].map((key) => postChat(app, ask({ stream }), {}, key));
    await settle();
    upstream.open();
    const responses = await Promise.all(pending);
    expect(upstream.calls).toHaveLength(2);
    expect(responses.map((response) => response.headers["x-gateway-cache"])).toEqual(["miss", "miss"]);
    for (const key of ["sk-a", "sk-b"]) {
      expect((await get(app, "/v1/gateway/budget", key)).spentUsd).toBeGreaterThan(0);
    }
  });

  it.each<[string, Json, Record<string, string>, Json, Record<string, string>]>([
    ["mensagens diferentes", {}, {}, { messages: [{ role: "user", content: "tchau" }] }, {}],
    ["ferramentas diferentes", {}, {}, { tools: [{ type: "function", function: { name: "a" } }] }, {}],
    ["com e sem streaming", {}, {}, { stream: true }, {}],
    ["reservas diferentes", {}, {}, {}, { "x-gateway-fallback": "off" }],
    ["cache desligado no pedido", {}, { "x-gateway-cache": "off" }, {}, { "x-gateway-cache": "off" }],
  ])("nao junta: %s", async (_title, firstBody, firstHeaders, secondBody, secondHeaders) => {
    const upstream = heldUpstream(greeting);
    const app = await start(ENV, { fetchImpl: upstream.fetchImpl });
    const pending = [
      postChat(app, ask(firstBody), firstHeaders, "sk-a"),
      postChat(app, ask(secondBody), secondHeaders, "sk-a"),
    ];
    await settle();
    upstream.open();
    await Promise.all(pending);
    expect(upstream.calls).toHaveLength(2);
  });

  it.each([false, true])("a falha chega a todos e nao fica presa, stream=%s", async (stream) => {
    let down = true;
    const upstream = heldUpstream((streaming) => (down ? upstreamError(503) : greeting(streaming)));
    const env = { ...ENV, MOCK_FALLBACK_ENABLED: "false" };
    const app = await start(env, { fetchImpl: upstream.fetchImpl });
    const pending = [1, 2].map(() => postChat(app, ask({ stream }), {}, "sk-a"));
    await settle();
    upstream.open();
    for (const response of await Promise.all(pending)) {
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe("providers_unavailable");
    }
    expect(upstream.calls).toHaveLength(1);
    const stats = await get(app, "/v1/gateway/stats");
    expect(stats).toMatchObject({ requests: 2, errors: 2 });
    expect(stats.providers.openai).toMatchObject({ upstreamCalls: 1, errors: 1 });
    expect((await get(app, "/v1/gateway/budget")).spentUsd).toBe(0);

    down = false;
    expect((await postChat(app, ask({ stream }), {}, "sk-a")).headers["x-gateway-cache"]).toBe("miss");
  });

  it("a falha no meio do stream chega aos dois, e so a chamada feita e cobrada", async () => {
    const upstream = heldUpstream(() =>
      sseResponse([...openAIFormat.stream({ text: "ola mundo" }).slice(0, 3), sseData({ error: { message: "caiu" } })]),
    );
    const app = await start({ ...ENV, GUARDRAIL_MODE: "off" }, { fetchImpl: upstream.fetchImpl });
    const pending = [1, 2].map(() => postChat(app, ask({ stream: true }), {}, "sk-a"));
    await settle();
    upstream.open();
    const bodies = (await Promise.all(pending)).map((response) => response.body);
    for (const body of bodies) {
      expect(body).toContain("upstream_stream_error");
      expect(body).not.toContain("[DONE]");
    }
    const stats = await get(app, "/v1/gateway/stats");
    expect(stats).toMatchObject({ requests: 2, errors: 2, cache: { misses: 1, coalesced: 1 } });
    expect(stats.providers.openai.upstreamCalls).toBe(1);
  });

  it("cada pedido junto conta no limite por minuto", async () => {
    const upstream = heldUpstream(greeting);
    const env = { ...ENV, GATEWAY_KEYS: "sk-a:ana:5:2" };
    const app = await start(env, { fetchImpl: upstream.fetchImpl });
    const pending = [1, 2, 3].map(() => postChat(app, ask(), {}, "sk-a"));
    await settle();
    upstream.open();
    const statuses = (await Promise.all(pending)).map((response) => response.statusCode);
    expect(statuses.sort()).toEqual([200, 200, 429]);
  });

  describe("desconexao num stream dividido", () => {
    /** Stream que manda o começo, espera o teste e depois manda o resto. */
    function slowStream() {
      const frames = openAIFormat.stream({ text: "primeira parte e segunda parte" });
      const signals: AbortSignal[] = [];
      let finish: () => void = () => undefined;
      const rest = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const fetchImpl: typeof fetch = async (_input, init) => {
        const signal = init?.signal as AbortSignal;
        signals.push(signal);
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            signal.addEventListener("abort", () => controller.error(new Error("abortado")));
            for (const frame of frames.slice(0, 3)) controller.enqueue(encoder.encode(frame));
            await rest;
            if (signal.aborted) return;
            for (const frame of frames.slice(3)) controller.enqueue(encoder.encode(frame));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      };
      return { fetchImpl, signals, finish };
    }

    async function connect(app: FastifyInstance) {
      const { port } = app.server.address() as AddressInfo;
      const request = http.request({
        host: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { authorization: `Bearer ${DEMO_KEY}`, "content-type": "application/json" },
      });
      request.on("error", () => undefined);
      request.end(JSON.stringify(ask({ stream: true })));
      const client = { text: "", cache: "", ended: false, leave: () => request.destroy() };
      await new Promise<void>((resolve) => {
        request.on("response", (response) => {
          client.cache = String(response.headers["x-gateway-cache"]);
          response.on("error", () => undefined);
          response.on("end", () => {
            client.ended = true;
          });
          response.on("data", (piece: Buffer) => {
            client.text += piece.toString("utf8");
            resolve();
          });
        });
      });
      return client;
    }

    async function startSlow() {
      const upstream = slowStream();
      const app = await start({ OPENAI_API_KEY: "a", GUARDRAIL_MODE: "off" }, { fetchImpl: upstream.fetchImpl });
      await app.listen({ host: "127.0.0.1", port: 0 });
      return { app, upstream, stats: () => get(app, "/v1/gateway/stats", DEMO_KEY) };
    }

    it("quem abriu a chamada sai e o outro recebe a resposta inteira", async () => {
      const { app, upstream, stats } = await startSlow();
      const first = await connect(app);
      const second = await connect(app);
      expect([first.cache, second.cache]).toEqual(["miss", "coalesced"]);
      first.leave();
      await settle();
      expect(upstream.signals.map((signal) => signal.aborted)).toEqual([false]);

      upstream.finish();
      await expect.poll(() => second.ended).toBe(true);
      expect(parseStream(second.text).content).toBe("primeira parte e segunda parte");
      expect(second.text).toContain("[DONE]");
      expect(await stats()).toMatchObject({ requests: 2, errors: 1, cache: { misses: 1, coalesced: 1 } });
      expect((await get(app, "/v1/gateway/budget", DEMO_KEY)).spentUsd).toBeGreaterThan(0);
    });

    it("quem pegou carona sai e nao derruba quem abriu", async () => {
      const { app, upstream, stats } = await startSlow();
      const first = await connect(app);
      const second = await connect(app);
      second.leave();
      await expect.poll(async () => (await stats()).errors).toBe(1);
      expect(upstream.signals[0]?.aborted).toBe(false);
      upstream.finish();
      await expect.poll(() => first.ended).toBe(true);
      expect(parseStream(first.text).content).toBe("primeira parte e segunda parte");
      expect(await stats()).toMatchObject({ requests: 2, errors: 1 });
    });

    it("quando todos saem, cancela o provedor, e o proximo pedido faz uma chamada nova", async () => {
      const { app, upstream, stats } = await startSlow();
      const clients = [await connect(app), await connect(app)];
      for (const client of clients) client.leave();
      await expect.poll(() => upstream.signals[0]?.aborted).toBe(true);
      await expect.poll(async () => (await stats()).errors).toBe(2);
      expect((await stats()).providers.openai.circuit).toBe("closed");

      const next = await connect(app);
      expect(next.cache).toBe("miss");
      expect(upstream.signals).toHaveLength(2);
      upstream.finish();
      await expect.poll(() => next.ended).toBe(true);
    });
  });
});
