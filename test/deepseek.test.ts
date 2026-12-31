import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Catalog, loadCatalog } from "../src/catalog.js";
import { loadConfig } from "../src/config.js";
import { createDeepSeekProvider, deepseekChatUrl } from "../src/providers/deepseek.js";
import type { FetchImpl } from "../src/providers/http.js";
import { resolveChain } from "../src/routing/router.js";
import type { CatalogModel, RequestedOptions } from "../src/types.js";
import {
  createApp,
  fakeUpstreams,
  geminiReply,
  jsonResponse,
  openAiReply,
  openAiSse,
  parseStream,
  postChat,
  sseResponse,
  upstreamError,
} from "./helpers/app.js";

const question = (content: string) => ({ messages: [{ role: "user", content }] });

describe("adaptador da DeepSeek", () => {
  it("monta a URL sem /v1 e sem barra duplicada", () => {
    expect(deepseekChatUrl("https://api.deepseek.com")).toBe("https://api.deepseek.com/chat/completions");
    expect(deepseekChatUrl("https://api.deepseek.com/")).toBe("https://api.deepseek.com/chat/completions");
    expect(deepseekChatUrl("http://proxy.local/deepseek//")).toBe("http://proxy.local/deepseek/chat/completions");
  });

  it("envia Authorization, model, max_tokens e os parametros do catalogo, e le o uso", async () => {
    let url = "";
    let headers = new Headers();
    let body: Record<string, unknown> = {};
    const fetchImpl: FetchImpl = async (input, init) => {
      url = String(input);
      headers = new Headers(init?.headers);
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        model: "deepseek-flash",
        choices: [{ message: { content: "ola" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 3 },
      });
    };
    const provider = createDeepSeekProvider({ apiKey: "chave-falsa", baseUrl: "https://api.deepseek.com", fetchImpl });
    expect(provider.isConfigured()).toBe(true);
    const result = await provider.complete({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "oi" }],
      temperature: 0,
      maxTokens: 64,
      timeoutMs: 1000,
      upstreamParams: { thinking: { type: "disabled" } },
    });
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer chave-falsa");
    expect(body).toMatchObject({
      model: "deepseek-flash",
      max_tokens: 64,
      temperature: 0,
      thinking: { type: "disabled" },
    });
    expect(result).toMatchObject({
      content: "ola",
      promptTokens: 12,
      completionTokens: 3,
      provider: "deepseek",
      upstreamModel: "deepseek-flash",
    });
  });

  it("upstreamParams nao sobrescreve model, messages nem max_tokens, com e sem streaming", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: FetchImpl = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.stream) return sseResponse(openAiSse(["ok"]));
      return jsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    };
    const provider = createDeepSeekProvider({ apiKey: "chave-falsa", baseUrl: "https://api.deepseek.com", fetchImpl });
    const call = {
      model: "deepseek-flash",
      messages: [{ role: "user" as const, content: "oi" }],
      temperature: 0,
      maxTokens: 64,
      timeoutMs: 1000,
      upstreamParams: {
        model: "deepseek-outro",
        messages: [{ role: "user", content: "injetado" }],
        max_tokens: 99999,
        thinking: { type: "disabled" },
      },
    };
    await provider.complete(call);
    for await (const _event of provider.stream({ ...call, signal: new AbortController().signal })) {
      // consome o stream
    }
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject({
        model: "deepseek-flash",
        messages: [{ role: "user", content: "oi" }],
        max_tokens: 64,
        thinking: { type: "disabled" },
      });
    }
  });

  it("sem chave fica desligado", () => {
    const provider = createDeepSeekProvider({ apiKey: "", baseUrl: "https://api.deepseek.com", fetchImpl: fetch });
    expect(provider.isConfigured()).toBe(false);
  });

  it("a configuracao usa a base oficial por padrao e aceita outra", () => {
    const base = loadConfig({ NODE_ENV: "test" });
    expect(base.deepseekApiKey).toBe("");
    expect(base.deepseekBaseUrl).toBe("https://api.deepseek.com");
    const custom = loadConfig({ NODE_ENV: "test", DEEPSEEK_BASE_URL: "http://proxy.local/ds" });
    expect(custom.deepseekBaseUrl).toBe("http://proxy.local/ds");
  });
});

describe("DeepSeek no catalogo e no roteamento", () => {
  const apps: FastifyInstance[] = [];
  const track = (app: FastifyInstance) => {
    apps.push(app);
    return app;
  };
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("deepseek-flash vai com thinking desligado e preco de pico", () => {
    const model = new Catalog().get("deepseek-flash");
    expect(model).toMatchObject({
      provider: "deepseek",
      upstreamModel: "deepseek-flash",
      inputPerMillion: 0.3,
      outputPerMillion: 1.2,
      upstreamParams: { thinking: { type: "disabled" } },
    });
  });

  it("o modelo auto tenta a DeepSeek primeiro", () => {
    const { chain } = resolveChain(new Catalog(), "auto", undefined);
    expect(chain[0]?.id).toBe("deepseek-flash");
    expect(chain.at(-1)?.id).toBe("mock");
  });

  it("atende deepseek-flash, manda o corpo certo e cobra pelo uso real", async () => {
    const upstreams = fakeUpstreams({
      deepseek: () => openAiReply("ola da deepseek", { prompt_tokens: 1000, completion_tokens: 1000 }),
    });
    const app = track(await createApp({ DEEPSEEK_API_KEY: "chave-falsa" }, { fetchImpl: upstreams.fetchImpl }));
    const response = await postChat(app, { model: "deepseek-flash", temperature: 0.3, ...question("oi") });
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe("ola da deepseek");
    expect(response.json().gateway).toMatchObject({ provider: "deepseek", fellback: false });
    // 1000 tokens a 0,30 e 1000 a 1,20 por milhao.
    expect(response.json().gateway.cost_usd).toBeCloseTo(0.0015, 9);

    const call = upstreams.calls[0];
    expect(call?.url).toBe("https://api.deepseek.com/chat/completions");
    expect(call?.headers.get("authorization")).toBe("Bearer chave-falsa");
    expect(call?.body).toMatchObject({
      model: "deepseek-flash",
      max_tokens: 256,
      thinking: { type: "disabled" },
    });
  });

  it("no streaming tambem desliga o thinking e le o uso do ultimo pedaco", async () => {
    const upstreams = fakeUpstreams({
      deepseek: () => sseResponse(openAiSse(["ola ", "mundo"], { prompt_tokens: 1000, completion_tokens: 1000 })),
    });
    const app = track(await createApp({ DEEPSEEK_API_KEY: "chave-falsa" }, { fetchImpl: upstreams.fetchImpl }));
    const response = await postChat(app, { model: "deepseek-flash", stream: true, ...question("oi") });
    expect(response.statusCode).toBe(200);
    const parsed = parseStream(response.body);
    expect(parsed.content).toBe("ola mundo");
    expect(parsed.done).toBe(true);
    expect(parsed.usage).toMatchObject({ prompt_tokens: 1000, completion_tokens: 1000 });
    expect(parsed.gateway?.cost_usd).toBeCloseTo(0.0015, 9);
    expect(upstreams.calls[0]?.url).toBe("https://api.deepseek.com/chat/completions");
    expect(upstreams.calls[0]?.body).toMatchObject({
      model: "deepseek-flash",
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: "disabled" },
    });
  });

  it("com erro da DeepSeek, cai para a reserva seguinte", async () => {
    const upstreams = fakeUpstreams({
      deepseek: () => upstreamError(503),
      gemini: () => geminiReply("reserva gemini"),
    });
    const app = track(
      await createApp({ DEEPSEEK_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl }),
    );
    const response = await postChat(app, { model: "deepseek-flash", ...question("oi") });
    expect(response.statusCode).toBe(200);
    expect(response.json().gateway).toMatchObject({ provider: "gemini", fellback: true });
    expect(upstreams.calls.map((call) => call.upstream)).toEqual(["deepseek", "gemini"]);
  });

  it("sem DEEPSEEK_API_KEY o provedor e pulado sem chamada de rede", async () => {
    const upstreams = fakeUpstreams({ gemini: () => geminiReply("sem deepseek") });
    const app = track(await createApp({ GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl }));
    const response = await postChat(app, { model: "deepseek-flash", ...question("oi") });
    expect(response.json().gateway).toMatchObject({ provider: "gemini", fellback: true });
    expect(upstreams.calls.map((call) => call.upstream)).toEqual(["gemini"]);

    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.json().providers.deepseek).toMatchObject({ configured: false });
  });

  it("sem DEEPSEEK_API_KEY o auto e as reservas seguem como antes", async () => {
    const upstreams = fakeUpstreams({
      openai: () => openAiReply("auto pela openai"),
      gemini: () => upstreamError(503),
    });
    const app = track(
      await createApp({ OPENAI_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl }),
    );
    const auto = await postChat(app, { model: "auto", ...question("oi") });
    // Gemini falha, Groq nao tem chave, e a OpenAI atende, como antes da DeepSeek entrar.
    expect(auto.json().gateway).toMatchObject({ provider: "openai", requested_model: "auto" });
    expect(upstreams.calls.map((call) => call.upstream)).toEqual(["gemini", "openai"]);
  });

  it("com DEEPSEEK_API_KEY o auto escolhe a DeepSeek, sem contar como fallback", async () => {
    const upstreams = fakeUpstreams({
      deepseek: () => openAiReply("auto pela deepseek"),
      openai: () => openAiReply("auto pela openai"),
    });
    const app = track(
      await createApp({ DEEPSEEK_API_KEY: "a", OPENAI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl }),
    );
    const response = await postChat(app, { model: "auto", ...question("oi") });
    expect(response.json().gateway).toMatchObject({ provider: "deepseek", requested_model: "auto", fellback: false });
    expect(upstreams.calls.map((call) => call.upstream)).toEqual(["deepseek"]);
  });

  it("GATEWAY_CATALOG_FILE aceita provider deepseek", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "catalogo-")), "catalog.json");
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: "deepseek-pro",
          provider: "deepseek",
          upstreamModel: "deepseek-v4-pro",
          inputPerMillion: 1,
          outputPerMillion: 2,
          fallbacks: ["deepseek-flash"],
          upstreamParams: { thinking: { type: "disabled" } },
        },
      ]),
    );
    expect(loadCatalog(file).get("deepseek-pro")?.provider).toBe("deepseek");

    const upstreams = fakeUpstreams({ deepseek: () => openAiReply("pro") });
    const app = track(
      await createApp({ DEEPSEEK_API_KEY: "a", GATEWAY_CATALOG_FILE: file }, { fetchImpl: upstreams.fetchImpl }),
    );
    const response = await postChat(app, { model: "deepseek-pro", ...question("oi") });
    expect(response.json().gateway).toMatchObject({ provider: "deepseek", fellback: false });
    expect(upstreams.calls[0]?.body).toMatchObject({ model: "deepseek-v4-pro", thinking: { type: "disabled" } });
  });
});

describe("parametros da DeepSeek", () => {
  const model = { id: "deepseek-flash" } as CatalogModel;
  const provider = createDeepSeekProvider({ apiKey: "x", baseUrl: "https://api.deepseek.com", fetchImpl: fetch });

  it.each<[string, Partial<RequestedOptions>]>([
    ["tools", { tools: [{ name: "buscar_clima" }] }],
    ["tool_choice", { toolChoice: "auto" }],
    ["parallel_tool_calls", { parallelToolCalls: false }],
    ["stop", { stop: ["fim"] }],
    ["response_format", { responseFormat: { type: "json_object" } }],
  ])("recusa %s em vez de descartar", (param, options) => {
    expect(provider.unsupported(model, { ...options, stream: false })).toBe(param);
  });

  it("aceita um pedido so com temperature", () => {
    expect(provider.unsupported(model, { temperature: 0.3, stream: false })).toBeNull();
  });

  it("ignora seed e top_p, menos o top_p 1, que e o valor que ela usa", () => {
    const ignored = (options: Partial<RequestedOptions>) => provider.ignored(model, { ...options, stream: false });
    expect(ignored({ topP: 0.5, seed: 7, temperature: 0.3 })).toEqual(["top_p", "seed"]);
    expect(ignored({ topP: 1 })).toEqual([]);
    expect(provider.unsupported(model, { topP: 0.5, seed: 7, stream: false })).toBeNull();
  });
});
