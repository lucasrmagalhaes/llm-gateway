import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  INVALID_SPAN_CONTEXT,
  metrics,
  SpanKind,
  SpanStatusCode,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  AggregationTemporality,
  type DataPoint,
  type Histogram,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { CONTENT_ATTRIBUTES } from "../src/observability/semconv.js";
import { exportTargets } from "../src/observability/targets.js";
import { Telemetry } from "../src/observability/telemetry.js";
import { MemoryStore, type Store } from "../src/store/store.js";
import {
  createApp,
  DEMO_KEY,
  fakeUpstreams,
  geminiReply,
  jsonResponse,
  openAiReply,
  openAiSse,
  postChat,
  sseData,
  sseResponse,
  upstreamError,
} from "./helpers/app.js";

/** Telemetria ligada a exportadores em memória: nada sai do processo. */
function harness(captureContent = false) {
  const spanExporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] });
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
  const meterProvider = new MeterProvider({ readers: [reader] });
  const telemetry = new Telemetry({
    tracerProvider,
    meterProvider,
    propagator: new W3CTraceContextPropagator(),
    captureContent,
  });
  return {
    telemetry,
    spans: () => spanExporter.getFinishedSpans(),
    async metrics(): Promise<ResourceMetrics[]> {
      await reader.forceFlush();
      return metricExporter.getMetrics();
    },
    async shutdown() {
      await meterProvider.shutdown();
      await tracerProvider.shutdown();
    },
  };
}

type Harness = ReturnType<typeof harness>;

/** Provedor de traces com defeito: `startSpan` lança, ou os spans lançam em toda chamada. */
function brokenTracerProvider(where: "startSpan" | "span"): TracerProvider {
  const fail = () => {
    throw new Error(`telemetria quebrada em ${where}`);
  };
  const span = {
    spanContext: () => INVALID_SPAN_CONTEXT,
    isRecording: () => true,
    setAttribute: fail,
    setAttributes: fail,
    addEvent: fail,
    addLink: fail,
    addLinks: fail,
    setStatus: fail,
    updateName: fail,
    recordException: fail,
    end: fail,
  };
  const tracer = { startSpan: where === "startSpan" ? fail : () => span, startActiveSpan: fail };
  return { getTracer: () => tracer } as unknown as TracerProvider;
}

function points(exported: ResourceMetrics[], name: string): DataPoint<unknown>[] {
  const metric = exported
    .at(-1)
    ?.scopeMetrics.flatMap((scope) => scope.metrics)
    .find((candidate) => candidate.descriptor.name === name);
  return (metric?.dataPoints ?? []) as DataPoint<unknown>[];
}

function counted(exported: ResourceMetrics[], name: string): number {
  return points(exported, name).reduce((sum, point) => sum + (point.value as number), 0);
}

function histogramCount(exported: ResourceMetrics[], name: string): number {
  return points(exported, name).reduce((sum, point) => sum + (point.value as Histogram).count, 0);
}

function only(spans: ReadableSpan[], predicate: (span: ReadableSpan) => boolean): ReadableSpan {
  const found = spans.filter(predicate);
  expect(found).toHaveLength(1);
  return found[0] as ReadableSpan;
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  return (app.server.address() as AddressInfo).port;
}

/** Pedido por um socket de verdade, para o cliente poder sumir no meio. */
function rawChat(port: number, headers: Record<string, string> = {}): http.ClientRequest {
  const client = http.request({
    host: "127.0.0.1",
    port,
    path: "/v1/chat/completions",
    method: "POST",
    headers: { authorization: `Bearer ${DEMO_KEY}`, "content-type": "application/json", ...headers },
  });
  // O socket destruído de propósito dispara um erro do lado do cliente.
  client.on("error", () => undefined);
  return client;
}

/** Tudo que um span leva de texto: atributos, status e eventos. */
function spanText(spans: ReadableSpan[]): string {
  return JSON.stringify(spans.map((span) => [span.attributes, span.status, span.events]));
}

const isServer = (span: ReadableSpan) => span.kind === SpanKind.SERVER;
const named = (name: string) => (span: ReadableSpan) => span.name === name;
const ask = (model: string, content = "oi", extra: Record<string, unknown> = {}) => ({
  model,
  messages: [{ role: "user", content }],
  ...extra,
});

describe("telemetria", () => {
  const apps: FastifyInstance[] = [];
  const harnesses: Harness[] = [];
  async function setup(
    env: Record<string, string> = {},
    options: { fetchImpl?: typeof fetch; capture?: boolean; store?: Store } = {},
  ) {
    const h = harness(options.capture);
    harnesses.push(h);
    const app = await createApp(env, { fetchImpl: options.fetchImpl, store: options.store, telemetry: h.telemetry });
    apps.push(app);
    return { app, h };
  }
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    await Promise.all(harnesses.splice(0).map((h) => h.shutdown()));
  });

  it("cria o span do servidor e um span filho gen_ai por tentativa", async () => {
    const { app, h } = await setup();
    const response = await postChat(app, ask("mock"), { "user-agent": "teste/1.0", "x-request-id": "pedido-123" });
    expect(response.statusCode).toBe(200);

    const spans = h.spans();
    expect(spans).toHaveLength(2);
    const server = only(spans, isServer);
    expect(server.name).toBe("POST /v1/chat/completions");
    expect(server.status.code).toBe(SpanStatusCode.UNSET);
    expect(server.attributes).toMatchObject({
      "http.request.method": "POST",
      "http.route": "/v1/chat/completions",
      "http.response.status_code": 200,
      "url.path": "/v1/chat/completions",
      "url.scheme": "http",
      "user_agent.original": "teste/1.0",
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": "mock",
      "gen_ai.provider.name": "mock",
      "gen_ai.response.finish_reasons": ["stop"],
      "user.id": "lucas",
      "gateway.cache": "miss",
      "gateway.fallback": false,
      "gateway.attempts": ["mock:ok"],
      // Atributos do span antigo (chat.completion), mantidos por compatibilidade.
      "gen_ai.system": "mock",
      "gen_ai.response.model": "mock",
    });
    expect(server.attributes["gateway.request.id"]).toBe("pedido-123");

    const attempt = only(spans, named("chat mock-1"));
    expect(attempt.kind).toBe(SpanKind.INTERNAL);
    expect(attempt.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    expect(attempt.spanContext().traceId).toBe(server.spanContext().traceId);
    expect(attempt.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "mock",
      "gen_ai.request.model": "mock-1",
      "gen_ai.request.max_tokens": 256,
      "gen_ai.request.temperature": 0,
      "gen_ai.response.model": "mock-1",
      "gen_ai.response.finish_reasons": ["stop"],
      "gateway.model.id": "mock",
      "gateway.attempt.outcome": "ok",
    });
    expect(attempt.attributes["gen_ai.usage.input_tokens"]).toBeGreaterThan(0);
    expect(attempt.attributes["gen_ai.usage.output_tokens"]).toBeGreaterThan(0);
    // O mock roda no próprio processo: não há servidor remoto.
    expect(attempt.attributes["server.address"]).toBeUndefined();
    expect(attempt.attributes["gen_ai.request.stream"]).toBeUndefined();
    // Sem opção explícita, nenhum texto de prompt ou resposta vai para os spans.
    for (const span of spans) {
      for (const key of CONTENT_ATTRIBUTES) expect(span.attributes[key]).toBeUndefined();
    }

    const exported = await h.metrics();
    expect(histogramCount(exported, "gen_ai.client.inference.duration")).toBe(1);
    expect(points(exported, "gen_ai.client.inference.duration")[0]?.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "mock",
      "gen_ai.request.model": "mock-1",
      "gen_ai.response.model": "mock-1",
    });
    expect(histogramCount(exported, "gen_ai.client.inference.operation.input_tokens")).toBe(1);
    expect(counted(exported, "gen_ai.client.inference.usage.input_tokens")).toBe(
      attempt.attributes["gen_ai.usage.input_tokens"],
    );
    expect(points(exported, "gen_ai.client.inference.usage.output_tokens")[0]?.attributes).toMatchObject({
      "gen_ai.token.modality": "text",
    });
    expect(points(exported, "http.server.request.duration")[0]?.attributes).toMatchObject({
      "http.request.method": "POST",
      "http.route": "/v1/chat/completions",
      "http.response.status_code": 200,
    });
    expect(points(exported, "llm_gateway.provider.attempts")[0]?.attributes).toMatchObject({
      "gateway.attempt.outcome": "ok",
    });
  });

  it("continua o trace de quem chamou pelo cabecalho traceparent", async () => {
    const { app, h } = await setup();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentId = "00f067aa0ba902b7";
    await postChat(app, ask("mock"), { traceparent: `00-${traceId}-${parentId}-01` });
    const server = only(h.spans(), isServer);
    expect(server.spanContext().traceId).toBe(traceId);
    expect(server.parentSpanContext?.spanId).toBe(parentId);
    expect(server.parentSpanContext?.isRemote).toBe(true);
    const attempt = only(h.spans(), named("chat mock-1"));
    expect(attempt.spanContext().traceId).toBe(traceId);
  });

  it("poe na tentativa que falhou os tokens que o provedor informou ter gasto", async () => {
    const upstreams = fakeUpstreams({
      gemini: () =>
        jsonResponse({
          candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }],
          usageMetadata: { promptTokenCount: 1000, thoughtsTokenCount: 400 },
        }),
      openai: () => openAiReply("ok"),
    });
    const { app, h } = await setup({ OPENAI_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl });
    await postChat(app, ask("gemini-3.5-flash-lite"));
    const failed = only(h.spans(), named("chat gemini-3.5-flash-lite"));
    expect(failed.attributes).toMatchObject({
      "gateway.attempt.outcome": "error",
      "gen_ai.usage.input_tokens": 1000,
      "gen_ai.usage.output_tokens": 400,
      "gateway.cost_usd": 0.0013,
    });
  });

  it("registra cada tentativa do fallback, com erro, servidor e provedor da convencao", async () => {
    const upstreams = fakeUpstreams({ openai: () => upstreamError(503), gemini: () => geminiReply("do gemini") });
    const { app, h } = await setup({ OPENAI_API_KEY: "a", GEMINI_API_KEY: "b" }, { fetchImpl: upstreams.fetchImpl });
    const response = await postChat(app, ask("gpt-6-luna"));
    expect(response.json().gateway.fellback).toBe(true);

    const spans = h.spans();
    const server = only(spans, isServer);
    expect(server.attributes).toMatchObject({
      "gateway.fallback": true,
      "gateway.attempts": ["gpt-6-luna:error", "gemini-3.5-flash-lite:ok"],
      "gen_ai.provider.name": "gcp.gemini",
      "gen_ai.system": "gemini",
    });

    const failed = only(spans, named("chat gpt-6-luna"));
    expect(failed.kind).toBe(SpanKind.CLIENT);
    expect(failed.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    expect(failed.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed.attributes).toMatchObject({
      "gen_ai.provider.name": "openai",
      "server.address": "api.openai.com",
      "server.port": 443,
      "error.type": "503",
      "gen_ai.response.finish_reasons": ["error"],
      "gateway.attempt.outcome": "error",
    });
    expect(failed.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();

    const served = only(spans, named("chat gemini-3.5-flash-lite"));
    expect(served.kind).toBe(SpanKind.CLIENT);
    expect(served.status.code).toBe(SpanStatusCode.UNSET);
    expect(served.attributes).toMatchObject({
      "gen_ai.provider.name": "gcp.gemini",
      "server.address": "generativelanguage.googleapis.com",
      "server.port": 443,
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 5,
      "gateway.attempt.outcome": "ok",
    });
    expect(served.attributes["gateway.cost_usd"]).toBeGreaterThan(0);

    const exported = await h.metrics();
    expect(points(exported, "llm_gateway.request.fallbacks")).toEqual([
      expect.objectContaining({
        value: 1,
        attributes: { "gen_ai.request.model": "gpt-6-luna", "gateway.model.id": "gemini-3.5-flash-lite" },
      }),
    ]);
    const durations = points(exported, "gen_ai.client.inference.duration");
    expect(durations.map((point) => point.attributes["error.type"]).sort()).toEqual(["503", undefined]);
    // A tentativa que falhou também entra no histograma de tokens, com zero.
    expect(histogramCount(exported, "gen_ai.client.inference.operation.input_tokens")).toBe(2);
    expect(counted(exported, "gen_ai.client.inference.usage.input_tokens")).toBe(10);
    const outcomes = points(exported, "llm_gateway.provider.attempts").map(
      (point) => point.attributes["gateway.attempt.outcome"],
    );
    expect(outcomes.sort()).toEqual(["error", "ok"]);
    expect(counted(exported, "llm_gateway.request.cost")).toBeGreaterThan(0);
  });

  it("mostra o provedor pulado pelo disjuntor aberto e publica o estado do circuito", async () => {
    const upstreams = fakeUpstreams({ openai: () => upstreamError(503), gemini: () => geminiReply("ok") });
    const { app, h } = await setup(
      { OPENAI_API_KEY: "a", GEMINI_API_KEY: "b", CIRCUIT_FAILURE_THRESHOLD: "1" },
      { fetchImpl: upstreams.fetchImpl },
    );
    await postChat(app, ask("gpt-6-luna", "primeiro"));
    await postChat(app, ask("gpt-6-luna", "segundo"));
    expect(upstreams.calls.filter((call) => call.upstream === "openai")).toHaveLength(1);

    const skipped = only(h.spans(), (span) => span.attributes["gateway.attempt.outcome"] === "skipped_circuit_open");
    expect(skipped.name).toBe("chat gpt-6-luna");
    expect(skipped.kind).toBe(SpanKind.INTERNAL);
    expect(skipped.status.code).toBe(SpanStatusCode.ERROR);
    expect(skipped.attributes["error.type"]).toBe("circuit_open");
    const servers = h.spans().filter(isServer);
    expect(skipped.parentSpanContext?.spanId).toBe(servers[1]?.spanContext().spanId);

    const exported = await h.metrics();
    const circuits = points(exported, "llm_gateway.provider.circuit_state");
    expect(circuits).toContainEqual(
      expect.objectContaining({ value: 2, attributes: { "gen_ai.provider.name": "openai" } }),
    );
    expect(circuits).toContainEqual(
      expect.objectContaining({ value: 0, attributes: { "gen_ai.provider.name": "gcp.gemini" } }),
    );
    // O pulo não é uma inferência: entra só no contador de tentativas.
    expect(histogramCount(exported, "gen_ai.client.inference.duration")).toBe(3);
    expect(
      points(exported, "llm_gateway.provider.attempts").find(
        (point) => point.attributes["gateway.attempt.outcome"] === "skipped_circuit_open",
      )?.value,
    ).toBe(1);
  });

  it("marca a resposta do cache com gateway.cache e sem tokens de uso", async () => {
    const { app, h } = await setup();
    await postChat(app, ask("mock", "pergunta repetida"));
    const second = await postChat(app, ask("mock", "pergunta repetida"));
    expect(second.headers["x-gateway-cache"]).toBe("exact");

    const servers = h.spans().filter(isServer);
    expect(servers).toHaveLength(2);
    const hitServer = servers[1] as ReadableSpan;
    expect(hitServer.attributes).toMatchObject({ "gateway.cache": "exact" });
    // A convenção GenAI v0.1.0 não tem atributo para resposta do cache: nada inventado em gen_ai.*.
    expect(hitServer.attributes["gen_ai.response.cached"]).toBeUndefined();
    const children = h.spans().filter((span) => span.parentSpanContext?.spanId === hitServer.spanContext().spanId);
    expect(children).toHaveLength(1);
    const cached = children[0] as ReadableSpan;
    expect(cached.name).toBe("chat mock");
    expect(cached.kind).toBe(SpanKind.INTERNAL);
    expect(cached.attributes["gen_ai.response.cached"]).toBeUndefined();
    expect(cached.attributes).toMatchObject({
      "gen_ai.provider.name": "mock",
      "gen_ai.request.model": "mock",
      "gen_ai.response.model": "mock-1",
      "gateway.cache": "exact",
    });
    expect(cached.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();

    const exported = await h.metrics();
    const lookups = points(exported, "llm_gateway.cache.lookups").map((point) => [
      point.attributes["gateway.cache"],
      point.value,
    ]);
    expect(lookups.sort()).toEqual([
      ["exact", 1],
      ["miss", 1],
    ]);
    const cachedDuration = points(exported, "gen_ai.client.inference.duration").find(
      (point) => point.attributes["gateway.cache"] === "exact",
    );
    expect((cachedDuration?.value as Histogram | undefined)?.count).toBe(1);
    // Nas tentativas, gen_ai.request.model é o modelo do provedor. O acerto de cache não chamou nenhum.
    expect(cachedDuration?.attributes["gen_ai.request.model"]).toBeUndefined();
    expect(cachedDuration?.attributes["gen_ai.response.model"]).toBe("mock-1");
    // gateway.cache separa a resposta do cache da chamada ao provedor, que fica sem ele.
    const durations = points(exported, "gen_ai.client.inference.duration");
    expect(durations).toHaveLength(2);
    expect(durations.filter((point) => point.attributes["gateway.cache"] === undefined)).toHaveLength(1);
    for (const point of durations) expect(point.attributes["gen_ai.response.cached"]).toBeUndefined();
    expect(counted(exported, "llm_gateway.cache.saved_cost")).toBeGreaterThan(0);
  });

  it("no streaming, o span da tentativa vai ate o fim do stream e mede o primeiro pedaco", async () => {
    const upstreams = fakeUpstreams({ openai: () => sseResponse(openAiSse(["Ola", ", mundo", "!"])) });
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl });
    const response = await postChat(app, ask("gpt-6-luna", "oi", { stream: true }));
    expect(response.statusCode).toBe(200);

    const spans = h.spans();
    const server = only(spans, isServer);
    expect(server.attributes).toMatchObject({
      "gateway.stream": true,
      "gen_ai.request.stream": true,
      "http.response.status_code": 200,
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 5,
    });
    expect(server.attributes["gateway.stream.ttft_ms"]).toBeGreaterThanOrEqual(0);
    expect(server.attributes["gen_ai.response.time_to_first_chunk"]).toBeGreaterThanOrEqual(0);

    const attempt = only(spans, named("chat gpt-6-luna"));
    expect(attempt.attributes).toMatchObject({
      "gen_ai.request.stream": true,
      "gen_ai.response.model": "upstream",
      "gen_ai.response.finish_reasons": ["stop"],
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 5,
      "gateway.attempt.outcome": "ok",
    });
    expect(attempt.attributes["gen_ai.response.time_to_first_chunk"]).toBeGreaterThanOrEqual(0);
    // A tentativa termina com o stream, antes do span do servidor. A ordem vem da exportação, que o
    // SimpleSpanProcessor faz dentro do end(), e não do horário de fim: o SDK grava o início com
    // Date.now(), em milissegundos inteiros, e a tentativa que termina menos de 1 ms antes do pedido
    // pode ficar com o horário de fim depois do dele.
    expect(spans.indexOf(attempt)).toBeLessThan(spans.indexOf(server));

    expect(attempt.attributes["gateway.usage.output_tokens_estimated"]).toBeUndefined();

    const exported = await h.metrics();
    expect(counted(exported, "gen_ai.client.inference.usage.output_tokens")).toBe(5);
    expect(histogramCount(exported, "gen_ai.client.inference.time_to_first_chunk")).toBe(1);
    // Três deltas: o primeiro mede o tempo até o primeiro pedaço, os outros dois o intervalo entre pedaços.
    expect(histogramCount(exported, "gen_ai.client.inference.time_per_output_chunk")).toBe(2);
  });

  it("sem a contagem do provedor, a estimativa de tokens fica fora das metricas de uso", async () => {
    // Um stream sem o pedaço final de uso: o gateway estima 4 caracteres por token.
    const upstreams = fakeUpstreams({
      openai: () =>
        sseResponse([
          sseData({ model: "upstream", choices: [{ delta: { content: "doze letras!" } }] }),
          sseData({ model: "upstream", choices: [{ delta: {}, finish_reason: "stop" }] }),
          "data: [DONE]\n\n",
        ]),
    });
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl });
    expect((await postChat(app, ask("gpt-6-luna", "oi", { stream: true }))).statusCode).toBe(200);

    // O span guarda a estimativa, com a marca, porque o custo sai dela.
    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.attributes).toMatchObject({
      "gen_ai.usage.output_tokens": 3,
      "gateway.usage.output_tokens_estimated": true,
    });
    // As métricas de uso não: 0 no histograma e nada no contador, como pede a convenção.
    const exported = await h.metrics();
    expect(points(exported, "gen_ai.client.inference.usage.output_tokens")).toHaveLength(0);
    const histogram = points(exported, "gen_ai.client.inference.operation.output_tokens")[0]?.value as
      | Histogram
      | undefined;
    expect(histogram?.count).toBe(1);
    expect(histogram?.sum).toBe(0);
  });

  it("stream que falha no meio fecha os dois spans com erro", async () => {
    const upstreams = fakeUpstreams({
      openai: () =>
        sseResponse([
          sseData({ choices: [{ delta: { content: "comeco " } }] }),
          sseData({ error: { message: "sobrecarga no meio do stream" } }),
        ]),
    });
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl });
    const response = await postChat(app, ask("gpt-6-luna", "oi", { stream: true }));
    expect(response.statusCode).toBe(200);

    const server = only(h.spans(), isServer);
    expect(server.status.code).toBe(SpanStatusCode.ERROR);
    expect(server.attributes).toMatchObject({
      "http.response.status_code": 200,
      "error.type": "upstream_stream_error",
    });
    expect(server.events.map((event) => event.name)).toContain("exception");
    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.status.code).toBe(SpanStatusCode.ERROR);
    expect(attempt.attributes).toMatchObject({ "error.type": "stream_error", "gateway.attempt.outcome": "error" });
    // O motivo de parada não veio: a convenção pede `error` no lugar, nos dois spans.
    expect(attempt.attributes["gen_ai.response.finish_reasons"]).toEqual(["error"]);
    expect(server.attributes["gen_ai.response.finish_reasons"]).toEqual(["error"]);
    // A mensagem do provedor vai ao cliente no quadro de erro, e não aos spans.
    expect(server.status.message).toBe("Falha no provedor openai: stream_error.");
    expect(spanText(h.spans())).not.toContain("sobrecarga");
    const exported = await h.metrics();
    expect(points(exported, "http.server.request.duration")[0]?.attributes["error.type"]).toBe("upstream_stream_error");
    expect(points(exported, "gen_ai.client.inference.duration")[0]?.attributes["error.type"]).toBe("stream_error");
    // As métricas de pedaço da convenção não têm error.type.
    const firstChunk = points(exported, "gen_ai.client.inference.time_to_first_chunk");
    expect(firstChunk).toHaveLength(1);
    expect(firstChunk[0]?.attributes["error.type"]).toBeUndefined();
    expect(firstChunk[0]?.attributes["gen_ai.provider.name"]).toBe("openai");
  });

  it("status e excecao dos spans levam so a descricao do gateway, sem a mensagem do provedor", async () => {
    const leaked = "Incorrect API key provided: sk-proj-****wxyz. Fale com ana@example.com";
    const upstreams = fakeUpstreams({ openai: () => upstreamError(401, leaked) });
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl });
    const response = await postChat(app, ask("gpt-6-luna"), { "x-gateway-fallback": "off" });
    expect(response.statusCode).toBe(503);
    // O cliente continua recebendo a mensagem inteira, na resposta.
    expect(response.json().error.message).toContain("Incorrect API key");

    const server = only(h.spans(), isServer);
    const description = "Erro do gateway: providers_unavailable.";
    expect(server.status).toEqual({ code: SpanStatusCode.ERROR, message: description });
    expect(server.events.map((event) => event.attributes)).toEqual([
      { "exception.type": "GatewayError", "exception.message": description },
    ]);
    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.status).toEqual({ code: SpanStatusCode.ERROR, message: "Falha no provedor openai: 401." });
    const text = spanText(h.spans());
    expect(text).not.toContain("sk-proj");
    expect(text).not.toContain("Incorrect API key");
    expect(text).not.toContain("ana@example.com");
  });

  it("evento de stream que nao e JSON nao repete o trecho ao cliente nem aos spans", async () => {
    const upstreams = fakeUpstreams({
      openai: () =>
        sseResponse([
          sseData({ model: "upstream", choices: [{ delta: { content: "comeco da resposta " } }] }),
          "data: meu cpf e 529.982.247-25\n\n",
        ]),
    });
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl });
    const response = await postChat(app, ask("gpt-6-luna", "oi", { stream: true }));
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("upstream_stream_error");
    expect(response.body).toContain("nao e JSON");
    expect(response.body).not.toContain("meu cpf");

    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.attributes["error.type"]).toBe("stream_error");
    const server = only(h.spans(), isServer);
    expect(server.status.message).toBe("Falha no provedor openai: stream_error.");
    expect(spanText(h.spans())).not.toContain("meu cpf");
  });

  it("cliente que fecha a conexao no meio do stream encerra os spans como cancelados", async () => {
    const fetchImpl: typeof fetch = async (_input, init) =>
      sseResponse([sseData({ choices: [{ delta: { content: "texto que o cliente chegou a ver " } }] })], {
        hangAfter: true,
        signal: init?.signal,
      });
    const { app, h } = await setup({ OPENAI_API_KEY: "a", GUARDRAIL_MODE: "off" }, { fetchImpl });
    const client = rawChat(await listen(app));
    client.end(JSON.stringify(ask("gpt-6-luna", "oi", { stream: true })));
    await new Promise<void>((resolve) => {
      client.on("response", (response) => {
        response.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes("chegou a ver")) resolve();
        });
      });
    });
    client.destroy();

    await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(2);
    const server = only(h.spans(), isServer);
    // A resposta já tinha começado: fica 200, e o cliente que saiu não é falha do gateway.
    expect(server.status.code).toBe(SpanStatusCode.UNSET);
    expect(server.attributes["gen_ai.response.finish_reasons"]).toEqual(["error"]);
    expect(server.attributes).toMatchObject({
      "http.response.status_code": 200,
      "error.type": "client_closed",
      "gateway.error.code": "client_closed",
    });
    expect(server.events).toHaveLength(0);
    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.status.code).toBe(SpanStatusCode.UNSET);
    expect(attempt.attributes).toMatchObject({ "error.type": "client_closed", "gateway.attempt.outcome": "cancelled" });
    // A geração cancelada não chegou ao motivo de parada: `error` no lugar dele, sem status de erro.
    expect(attempt.attributes["gen_ai.response.finish_reasons"]).toEqual(["error"]);
  });

  it("cliente que desiste antes do primeiro pedaco fecha os spans com 499 e sem erro", async () => {
    let upstreamCalled: () => void = () => undefined;
    const called = new Promise<void>((resolve) => {
      upstreamCalled = resolve;
    });
    const fetchImpl: typeof fetch = async (_input, init) => {
      upstreamCalled();
      return sseResponse([], { hangAfter: true, signal: init?.signal });
    };
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl });
    const client = rawChat(await listen(app));
    client.end(JSON.stringify(ask("gpt-6-luna", "oi", { stream: true })));
    await called;
    client.destroy();

    await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(2);
    const server = only(h.spans(), isServer);
    expect(server.status.code).toBe(SpanStatusCode.UNSET);
    expect(server.attributes).toMatchObject({
      "http.response.status_code": 499,
      "error.type": "client_closed",
      "gateway.error.code": "client_closed",
    });
    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.status.code).toBe(SpanStatusCode.UNSET);
    expect(attempt.attributes).toMatchObject({ "error.type": "client_closed", "gateway.attempt.outcome": "cancelled" });
    // A geração cancelada não chegou ao motivo de parada: `error` no lugar dele, sem status de erro.
    expect(attempt.attributes["gen_ai.response.finish_reasons"]).toEqual(["error"]);
  });

  it("cliente que sai quando o primeiro pedaco chega fecha os spans antes de o stream ser lido", async () => {
    // O provedor responde logo depois de o cliente sair: o stream nasce com o cliente já fora, e
    // ninguém chega a lê-lo. O acerto de contas e os spans não podem depender da leitura.
    let upstreamCalled: () => void = () => undefined;
    const called = new Promise<void>((resolve) => {
      upstreamCalled = resolve;
    });
    const fetchImpl: typeof fetch = async (_input, init) => {
      upstreamCalled();
      await new Promise((resolve) => init?.signal?.addEventListener("abort", resolve, { once: true }));
      return sseResponse(openAiSse(["Ola"]));
    };
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl });
    const client = rawChat(await listen(app));
    client.end(JSON.stringify(ask("gpt-6-luna", "oi", { stream: true })));
    await called;
    client.destroy();

    await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(2);
    const server = only(h.spans(), isServer);
    expect(server.status.code).toBe(SpanStatusCode.UNSET);
    expect(server.attributes).toMatchObject({
      "error.type": "client_closed",
      "gateway.error.code": "client_closed",
      "gen_ai.response.finish_reasons": ["error"],
    });
    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.status.code).toBe(SpanStatusCode.UNSET);
    expect(attempt.attributes).toMatchObject({ "error.type": "client_closed", "gateway.attempt.outcome": "cancelled" });
    const exported = await h.metrics();
    const requests = points(exported, "http.server.request.duration");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.attributes["error.type"]).toBe("client_closed");
    // Os dois spans fecham uma vez só, mesmo que o stream seja lido depois.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.spans()).toHaveLength(2);
  });

  it("o uso de uma tentativa cancelada depois de recebe-lo entra nos contadores sem error.type", async () => {
    // Uma resposta sem texto: o primeiro evento do provedor já é o final, com o uso. O cliente sai
    // antes de o stream ser lido, e a tentativa termina cancelada depois de ter recebido o uso.
    let upstreamCalled: () => void = () => undefined;
    const called = new Promise<void>((resolve) => {
      upstreamCalled = resolve;
    });
    const fetchImpl: typeof fetch = async (_input, init) => {
      upstreamCalled();
      await new Promise((resolve) => init?.signal?.addEventListener("abort", resolve, { once: true }));
      return sseResponse(openAiSse([]));
    };
    const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl });
    const client = rawChat(await listen(app));
    client.end(JSON.stringify(ask("gpt-6-luna", "oi", { stream: true })));
    await called;
    client.destroy();

    await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(2);
    const attempt = only(h.spans(), named("chat gpt-6-luna"));
    expect(attempt.attributes).toMatchObject({
      "error.type": "client_closed",
      "gateway.attempt.outcome": "cancelled",
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 5,
    });
    const exported = await h.metrics();
    // A convenção pede o uso também das operações que falharam, e os contadores dela não têm error.type.
    for (const name of ["gen_ai.client.inference.usage.input_tokens", "gen_ai.client.inference.usage.output_tokens"]) {
      const usage = points(exported, name);
      expect(usage).toHaveLength(1);
      expect(usage[0]?.attributes["error.type"]).toBeUndefined();
      expect(usage[0]?.attributes).toMatchObject({ "gen_ai.provider.name": "openai", "gen_ai.token.modality": "text" });
    }
    expect(counted(exported, "gen_ai.client.inference.usage.input_tokens")).toBe(10);
    expect(counted(exported, "gen_ai.client.inference.usage.output_tokens")).toBe(5);
    // A duração e os histogramas de tokens continuam com error.type, como na convenção.
    for (const name of ["gen_ai.client.inference.duration", "gen_ai.client.inference.operation.input_tokens"]) {
      expect(points(exported, name)[0]?.attributes["error.type"]).toBe("client_closed");
    }
  });

  it("cliente que desiste no meio do envio do corpo fecha o span do pedido", async () => {
    const { app, h } = await setup();
    const port = await listen(app);
    // O corpo anunciado é maior que o enviado: o Fastify fica esperando o resto, e a rota não roda.
    const client = rawChat(port, { "content-length": "100" });
    const received = new Promise<void>((resolve) => app.server.once("request", () => setImmediate(resolve)));
    client.write('{"model":');
    await received;
    client.destroy();

    await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(1);
    const server = only(h.spans(), isServer);
    expect(server.status.code).toBe(SpanStatusCode.UNSET);
    expect(server.attributes).toMatchObject({
      "http.response.status_code": 499,
      "error.type": "client_closed",
      "gateway.error.code": "client_closed",
    });
    // A rota não chegou a ler o pedido: nada de gen_ai.* nem de tentativa.
    expect(server.attributes["gen_ai.request.model"]).toBeUndefined();
    const exported = await h.metrics();
    expect(points(exported, "http.server.request.duration")[0]?.attributes).toMatchObject({
      "http.response.status_code": 499,
      "error.type": "client_closed",
    });
  });

  it("erro do cliente fica sem status de erro, e erro do gateway marca o span", async () => {
    const { app, h } = await setup();
    const unknown = await postChat(app, ask("modelo-que-nao-existe"));
    expect(unknown.statusCode).toBe(400);
    const missingKey = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: ask("mock") });
    expect(missingKey.statusCode).toBe(401);
    const unavailable = await postChat(app, ask("mock-fail"), { "x-gateway-fallback": "off" });
    expect(unavailable.statusCode).toBe(503);
    const brokenJson = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${DEMO_KEY}`, "content-type": "application/json" },
      payload: "{nao e json",
    });

    const servers = h.spans().filter(isServer);
    expect(servers.map((span) => span.attributes["http.response.status_code"])).toEqual([
      400,
      401,
      503,
      brokenJson.statusCode,
    ]);
    const [badModel, noKey, down] = servers as [ReadableSpan, ReadableSpan, ReadableSpan];
    expect(badModel.status.code).toBe(SpanStatusCode.UNSET);
    expect(badModel.attributes).toMatchObject({
      "gateway.error.code": "unknown_model",
      "gen_ai.request.model": "modelo-que-nao-existe",
    });
    expect(badModel.attributes["error.type"]).toBeUndefined();
    expect(noKey.attributes["gateway.error.code"]).toBe("missing_api_key");
    expect(down.status.code).toBe(SpanStatusCode.ERROR);
    expect(down.attributes).toMatchObject({
      "error.type": "503",
      "gateway.error.code": "providers_unavailable",
      "gateway.attempts": ["mock-fail:error"],
    });
    expect(down.events.map((event) => event.name)).toEqual(["exception"]);
    const failedAttempt = only(h.spans(), named("chat mock-fail"));
    expect(failedAttempt.attributes["error.type"]).toBe("503");

    const exported = await h.metrics();
    expect(histogramCount(exported, "http.server.request.duration")).toBe(4);
  });

  it("erro interno que nao e do gateway vira 500 com a classe do erro, sem a mensagem", async () => {
    // Uma dependência do pedido que falha com um erro comum. O roteador converte as falhas de
    // provedor em GatewayError, então só um erro assim, como o do store, chega cru ao catch da rota.
    class BrokenStore extends MemoryStore {
      override async incrBy(): Promise<number> {
        throw new TypeError("conexao com redis://usuario:senha-secreta@redis.interno recusada");
      }
    }
    const { app, h } = await setup({}, { store: new BrokenStore() });
    const response = await postChat(app, ask("mock"));
    expect(response.statusCode).toBe(500);
    expect(response.json().error.code).toBe("internal_error");

    // A rota fecha o span, e o hook de resposta não o fecha de novo.
    expect(h.spans()).toHaveLength(1);
    const server = only(h.spans(), isServer);
    const description = "Erro interno: TypeError.";
    expect(server.status).toEqual({ code: SpanStatusCode.ERROR, message: description });
    expect(server.attributes).toMatchObject({
      "http.response.status_code": 500,
      "error.type": "TypeError",
      "gen_ai.request.model": "mock",
    });
    expect(server.attributes["gateway.error.code"]).toBeUndefined();
    expect(server.events.map((event) => event.attributes)).toEqual([
      { "exception.type": "TypeError", "exception.message": description },
    ]);
    expect(spanText(h.spans())).not.toContain("senha-secreta");
    const exported = await h.metrics();
    expect(points(exported, "http.server.request.duration")[0]?.attributes).toMatchObject({
      "http.response.status_code": 500,
      "error.type": "TypeError",
    });
  });

  it("um SDK com defeito nao muda a resposta, o roteamento nem o disjuntor", async () => {
    for (const where of ["startSpan", "span"] as const) {
      const upstreams = fakeUpstreams({
        openai: (call) => (call.body.stream ? sseResponse(openAiSse(["Ola", "!"])) : openAiReply("da openai")),
        gemini: () => geminiReply("do gemini"),
      });
      const telemetry = new Telemetry({
        tracerProvider: brokenTracerProvider(where),
        meterProvider: new MeterProvider(),
        propagator: new W3CTraceContextPropagator(),
        captureContent: true,
      });
      // Um disjuntor que abre na primeira falha: um erro da telemetria contado como falha da OpenAI o abriria.
      const app = await createApp(
        { OPENAI_API_KEY: "a", GEMINI_API_KEY: "b", CIRCUIT_FAILURE_THRESHOLD: "1" },
        { fetchImpl: upstreams.fetchImpl, telemetry },
      );
      apps.push(app);

      const plain = await postChat(app, ask("gpt-6-luna", `sem stream ${where}`));
      expect(plain.statusCode).toBe(200);
      expect(plain.json().gateway).toMatchObject({ provider: "openai", fellback: false });
      const cached = await postChat(app, ask("gpt-6-luna", `sem stream ${where}`));
      expect(cached.headers["x-gateway-cache"]).toBe("exact");
      const streamed = await postChat(app, ask("gpt-6-luna", `com stream ${where}`, { stream: true }));
      expect(streamed.statusCode).toBe(200);
      expect(streamed.body).toContain("Ola!");
      expect(streamed.body).toContain("data: [DONE]");
      expect(streamed.body).not.toContain("upstream_stream_error");
      expect(upstreams.calls.map((call) => call.upstream)).toEqual(["openai", "openai"]);
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.json().providers.openai.circuit).toBe("closed");
    }
  });

  it("com captura ligada, grava prompt e resposta ja redigidos pelos guardrails", async () => {
    const { app, h } = await setup({}, { capture: true });
    await postChat(app, ask("mock", "meu email e ana@example.com"));
    await postChat(app, ask("mock", "meu email e ana@example.com"));
    const attempt = only(h.spans(), named("chat mock-1"));
    const input = String(attempt.attributes["gen_ai.input.messages"]);
    const output = String(attempt.attributes["gen_ai.output.messages"]);
    expect(JSON.parse(input)).toEqual([{ role: "user", parts: [{ type: "text", content: "meu email e [email]" }] }]);
    expect(JSON.parse(output)[0]).toMatchObject({ role: "assistant" });
    expect(output).toContain("[email]");
    const cached = only(h.spans(), (span) => span.attributes["gateway.cache"] === "exact" && !isServer(span));
    expect(String(cached.attributes["gen_ai.output.messages"])).toContain("[email]");
    for (const span of h.spans()) expect(JSON.stringify(span.attributes)).not.toContain("ana@example.com");
  });

  describe("pedidos juntados", () => {
    const servers = (h: Harness, cache: string) =>
      h.spans().filter((span) => isServer(span) && span.attributes["gateway.cache"] === cache);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 30));

    /** OpenAI simulada que segura a segunda parte do stream ate o teste liberar. */
    function heldStream(ending: string[]) {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchImpl: typeof fetch = async (_input, init) => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error("abortado")), { once: true });
            controller.enqueue(encoder.encode(sseData({ choices: [{ delta: { content: "comeco " } }] })));
            await gate;
            if (init?.signal?.aborted) return;
            for (const frame of ending) controller.enqueue(encoder.encode(frame));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      };
      return { fetchImpl, release: () => release() };
    }

    /** Abre um stream por socket e resolve quando o primeiro texto chega. `ended` diz se a resposta terminou. */
    async function openClient(port: number) {
      const client = rawChat(port);
      client.end(JSON.stringify(ask("gpt-6-luna", "oi", { stream: true })));
      let body = "";
      let finish: () => void = () => undefined;
      const ended = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await new Promise<void>((resolve) => {
        client.on("response", (response) => {
          response.on("data", (chunk: Buffer) => {
            body += chunk.toString("utf8");
            if (body.includes("comeco")) resolve();
          });
          response.on("end", () => finish());
          response.on("error", () => undefined);
        });
      });
      return { leave: () => client.destroy(), ended, body: () => body };
    }

    it("sem stream, so um pedido tem tentativa e custo, e o outro aparece como coalesced", async () => {
      let answer: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const upstreams = fakeUpstreams({
        openai: async () => {
          await gate;
          return openAiReply("ok");
        },
      });
      const { app, h } = await setup({ OPENAI_API_KEY: "a" }, { fetchImpl: upstreams.fetchImpl });
      const pending = [1, 2].map(() => postChat(app, ask("gpt-6-luna", "oi")));
      await pause();
      answer();
      await Promise.all(pending);

      expect(h.spans()).toHaveLength(3);
      const [paid] = servers(h, "miss");
      const [free] = servers(h, "coalesced");
      const attempt = only(h.spans(), named("chat gpt-6-luna"));
      expect(attempt.parentSpanContext?.spanId).toBe(paid?.spanContext().spanId);
      expect(paid?.attributes["gateway.cost_usd"]).toBeGreaterThan(0);
      expect(free?.attributes["gateway.cost_usd"]).toBe(0);
      expect(free?.attributes["gateway.cost_saved_usd"]).toBe(paid?.attributes["gateway.cost_usd"]);
    });

    it("quem abriu o stream sai: o span dele fecha como client_closed com o custo da chamada inteira", async () => {
      const upstream = heldStream(openAiSse(["fim"]));
      const { app, h } = await setup({ OPENAI_API_KEY: "a", GUARDRAIL_MODE: "off" }, { fetchImpl: upstream.fetchImpl });
      const port = await listen(app);
      const leader = await openClient(port);
      const follower = await openClient(port);
      leader.leave();
      await pause();
      upstream.release();
      await follower.ended;
      expect(follower.body()).toContain("[DONE]");

      await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(3);
      const [paid] = servers(h, "miss");
      const [free] = servers(h, "coalesced");
      expect(paid?.attributes).toMatchObject({ "error.type": "client_closed", "http.response.status_code": 200 });
      expect(paid?.attributes["gateway.cost_usd"]).toBeGreaterThan(0);
      expect(paid?.status.code).toBe(SpanStatusCode.UNSET);
      expect(free?.attributes).toMatchObject({ "gateway.cost_usd": 0, "http.response.status_code": 200 });
      expect(free?.attributes).not.toHaveProperty("error.type");
      // A chamada ao provedor foi ate o fim por causa de quem ficou.
      const attempt = only(h.spans(), named("chat gpt-6-luna"));
      expect(attempt.attributes["gateway.attempt.outcome"]).toBe("ok");
    });

    it("quem pegou carona sai: so o span dele fecha como client_closed", async () => {
      const upstream = heldStream(openAiSse(["fim"]));
      const { app, h } = await setup({ OPENAI_API_KEY: "a", GUARDRAIL_MODE: "off" }, { fetchImpl: upstream.fetchImpl });
      const port = await listen(app);
      const leader = await openClient(port);
      const follower = await openClient(port);
      follower.leave();
      await expect.poll(() => servers(h, "coalesced").length, { timeout: 2000 }).toBe(1);
      upstream.release();
      await leader.ended;

      await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(3);
      const [free] = servers(h, "coalesced");
      expect(free?.attributes).toMatchObject({ "error.type": "client_closed", "gateway.cost_usd": 0 });
      expect(servers(h, "miss")[0]?.attributes).not.toHaveProperty("error.type");
    });

    it("falha do provedor no meio marca os dois pedidos, com custo so no que fez a chamada", async () => {
      const upstream = heldStream([sseData({ error: { message: "caiu" } })]);
      const { app, h } = await setup({ OPENAI_API_KEY: "a", GUARDRAIL_MODE: "off" }, { fetchImpl: upstream.fetchImpl });
      const port = await listen(app);
      const clients = [await openClient(port), await openClient(port)];
      upstream.release();
      await Promise.all(clients.map((client) => client.ended));

      await expect.poll(() => h.spans().length, { timeout: 2000 }).toBe(3);
      for (const span of [...servers(h, "miss"), ...servers(h, "coalesced")]) {
        expect(span.attributes["error.type"]).toBe("upstream_stream_error");
        expect(span.status.code).toBe(SpanStatusCode.ERROR);
      }
      expect(servers(h, "coalesced")[0]?.attributes["gateway.cost_usd"]).toBe(0);
      expect(servers(h, "miss")[0]?.attributes["gateway.cost_usd"]).toBeGreaterThan(0);
    });
  });
});

describe("telemetria desligada", () => {
  afterEach(() => {
    trace.disable();
    metrics.disable();
  });

  it("so liga com algum destino configurado", () => {
    const enabled = (env: Record<string, string>) => exportTargets(loadConfig(env)).enabled;
    expect(enabled({})).toBe(false);
    // As chaves num self-hosted sem o id do projeto mantêm o envio antigo, pela API de ingestão, sem o SDK.
    const keys = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "http://langfuse.interno" };
    expect(enabled(keys)).toBe(false);
    expect(enabled({ ...keys, LANGFUSE_EXPORT: "otlp" })).toBe(true);
    expect(enabled({ ...keys, LANGFUSE_EXPORT: "otlp", OTEL_SDK_DISABLED: "true" })).toBe(false);
    // No Langfuse Cloud, ou com o id do projeto, o `auto` vai por OTLP.
    expect(enabled({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" })).toBe(true);
    expect(enabled({ LANGFUSE_SECRET_KEY: "sk", LANGFUSE_PROJECT_ID: "projeto-1" })).toBe(true);
    expect(enabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" })).toBe(true);
    expect(enabled({ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://collector:4318/v1/metrics" })).toBe(true);
  });

  it("sem configuracao, nenhum span nem metrica chega aos provedores globais", async () => {
    const spanExporter = new InMemorySpanExporter();
    const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] });
    trace.setGlobalTracerProvider(tracerProvider);
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
    const meterProvider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(meterProvider);

    const app = await createApp();
    try {
      const response = await postChat(app, ask("mock"));
      expect(response.statusCode).toBe(200);
      const streamed = await postChat(app, ask("mock", "stream", { stream: true }));
      expect(streamed.statusCode).toBe(200);
      await reader.forceFlush();
      expect(spanExporter.getFinishedSpans()).toHaveLength(0);
      const exported = metricExporter.getMetrics().flatMap((resource) => resource.scopeMetrics);
      expect(exported.flatMap((scope) => scope.metrics)).toHaveLength(0);
    } finally {
      await app.close();
      await meterProvider.shutdown();
      await tracerProvider.shutdown();
    }
  });
});
