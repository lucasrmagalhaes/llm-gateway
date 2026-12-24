import http from "node:http";
import type { AddressInfo } from "node:net";
import { SpanKind, trace } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { GatewayError, ProviderError } from "../src/errors.js";
import {
  FetchOtlpSpanExporter,
  langfuseTransform,
  stripContent,
  TransformingSpanExporter,
} from "../src/observability/exporters.js";
import { buildLangfuseBatch, sendLangfuse } from "../src/observability/langfuse.js";
import { startTelemetry } from "../src/observability/otel.js";
import { attemptErrorType, errorMessage, genAiProviderName } from "../src/observability/semconv.js";
import { exportTargets, langfuseOtlpTarget } from "../src/observability/targets.js";
import { createApp, fakeUpstreams, jsonResponse, postChat } from "./helpers/app.js";

/** Collector OTLP/HTTP falso em 127.0.0.1: guarda caminho, cabeçalhos e corpo de cada envio. */
async function otlpSink() {
  const received: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      received.push({ path: request.url ?? "", headers: request.headers, body });
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const langfuseEnv = { LANGFUSE_PUBLIC_KEY: "pk-teste", LANGFUSE_SECRET_KEY: "sk-teste" };

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("langfuse", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("nao coloca o texto do pedido no lote quando o conteudo fica de fora", () => {
    const batch = buildLangfuseBatch({
      traceId: "t1",
      generationId: "g1",
      now: "2026-11-20T00:00:00.000Z",
      userId: "lucas",
      model: "mock",
      provider: "mock",
      cache: "miss",
      latencyMs: 12,
      promptTokens: 4,
      completionTokens: 8,
      costUsd: 0.0001,
    });
    expect(batch).toHaveLength(2);
    expect(batch[0]?.body.input).toBeUndefined();
    expect(batch[1]?.body.usage).toMatchObject({ promptTokens: 4, completionTokens: 8, totalTokens: 12 });
  });

  it("nao chama a rede sem as duas chaves e acusa resposta de erro", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({}, 500) });
    const base = { baseUrl: "https://langfuse.exemplo/", batch: [], fetchImpl: upstreams.fetchImpl };
    await sendLangfuse({ ...base, publicKey: "", secretKey: "sk" });
    expect(upstreams.calls).toHaveLength(0);
    await expect(sendLangfuse({ ...base, publicKey: "pk", secretKey: "sk" })).rejects.toThrow(/500/);
    expect(upstreams.calls[0]?.url).toBe("https://langfuse.exemplo/api/public/ingestion");
  });

  it("envia o trace com autenticacao basica e sem o texto por padrao", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({ successes: [] }, 207) });
    const app = await createApp(langfuseEnv, { fetchImpl: upstreams.fetchImpl });
    apps.push(app);
    await postChat(app, { model: "mock", messages: [{ role: "user", content: "texto reservado do cliente" }] });
    await flush();

    expect(upstreams.calls).toHaveLength(1);
    const call = upstreams.calls[0];
    expect(call?.headers.get("authorization")).toBe(`Basic ${Buffer.from("pk-teste:sk-teste").toString("base64")}`);
    const sent = JSON.stringify(call?.body);
    expect(sent).not.toContain("texto reservado");
    expect(sent).toContain('"userId":"lucas"');
    expect(sent).toContain('"cache":"miss"');
  });

  it("inclui o texto so com LANGFUSE_SEND_CONTENT=true, ja redigido pelos guardrails", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({}, 207) });
    const app = await createApp({ ...langfuseEnv, LANGFUSE_SEND_CONTENT: "true" }, { fetchImpl: upstreams.fetchImpl });
    apps.push(app);
    await postChat(app, { model: "mock", messages: [{ role: "user", content: "meu email e ana@example.com" }] });
    await flush();
    const sent = JSON.stringify(upstreams.calls[0]?.body);
    expect(sent).toContain("meu email e [email]");
    expect(sent).not.toContain("ana@example.com");
  });

  it("uma falha do Langfuse nao derruba o pedido", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({}, 500) });
    const app = await createApp(langfuseEnv, { fetchImpl: upstreams.fetchImpl });
    apps.push(app);
    const response = await postChat(app, { model: "mock", messages: [{ role: "user", content: "oi" }] });
    await flush();
    expect(response.statusCode).toBe(200);
    expect(upstreams.calls).toHaveLength(1);
  });
});

describe("sdk do OpenTelemetry", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sem destino nao liga o SDK nem registra provedor global", async () => {
    const handle = await startTelemetry(loadConfig({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" }));
    expect(handle.enabled).toBe(false);
    expect(trace.getTracer("teste").startSpan("nada").isRecording()).toBe(false);
    await expect(handle.shutdown()).resolves.toBeUndefined();
  });

  it("exporta traces e metricas ao collector e traces ao Langfuse, cada destino com o seu conteudo", async () => {
    const sink = await otlpSink();
    // Credencial do collector, lida do ambiente pelo exportador padrão. Não pode chegar ao Langfuse.
    vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", "x-collector-token=segredo-do-collector");
    const env = {
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      OTEL_LOG_LEVEL: "none",
      OTEL_EXPORTER_OTLP_ENDPOINT: sink.base,
      LANGFUSE_PUBLIC_KEY: "pk-lf",
      LANGFUSE_SECRET_KEY: "sk-lf",
      LANGFUSE_BASE_URL: `${sink.base}/langfuse/`,
      LANGFUSE_EXPORT: "otlp",
      LANGFUSE_SEND_CONTENT: "true",
    };
    const handle = await startTelemetry(loadConfig(env));
    expect(handle.enabled).toBe(true);
    // Qualquer chamada à API de ingestão do Langfuse cairia aqui.
    const upstreams = fakeUpstreams({});
    const app = await createApp(env, { fetchImpl: upstreams.fetchImpl });
    try {
      const response = await postChat(app, {
        model: "mock",
        messages: [{ role: "user", content: "meu email e ana@example.com" }],
      });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
      await handle.shutdown();
      await sink.close();
    }

    expect(upstreams.calls).toHaveLength(0);
    const at = (path: string) => sink.received.filter((request) => request.path === path);
    const collectorTraces = at("/v1/traces");
    const collectorMetrics = at("/v1/metrics");
    const langfuse = at("/langfuse/api/public/otel/v1/traces");
    expect(collectorTraces.length).toBeGreaterThan(0);
    expect(collectorMetrics.length).toBeGreaterThan(0);
    expect(langfuse.length).toBeGreaterThan(0);

    expect(collectorTraces[0]?.headers["x-collector-token"]).toBe("segredo-do-collector");
    expect(langfuse[0]?.headers["x-collector-token"]).toBeUndefined();
    expect(langfuse[0]?.headers.authorization).toBe(`Basic ${Buffer.from("pk-lf:sk-lf").toString("base64")}`);
    expect(langfuse[0]?.headers["x-langfuse-ingestion-version"]).toBe("4");
    expect(langfuse[0]?.headers["content-type"]).toBe("application/json");

    const collectorBody = collectorTraces.map((request) => request.body).join("\n");
    const langfuseBody = langfuse.map((request) => request.body).join("\n");
    expect(collectorBody).toContain("POST /v1/chat/completions");
    expect(collectorBody).toContain("llm-gateway");
    // O collector está em NO_CONTENT; o Langfuse tem LANGFUSE_SEND_CONTENT=true.
    expect(collectorBody).not.toContain("gen_ai.input.messages");
    expect(langfuseBody).toContain("gen_ai.input.messages");
    expect(langfuseBody).toContain("[email]");
    expect(langfuseBody).toContain("langfuse.observation.type");
    expect(`${collectorBody}${langfuseBody}`).not.toContain("ana@example.com");
    expect(collectorMetrics.map((request) => request.body).join("\n")).toContain("gen_ai.client.inference.duration");
  });

  it("so com metricas, nao liga o SDK de traces", async () => {
    const sink = await otlpSink();
    const env = { NODE_ENV: "test", OTEL_LOG_LEVEL: "none", OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${sink.base}/m` };
    const handle = await startTelemetry(loadConfig(env));
    try {
      expect(handle.enabled).toBe(true);
      expect(trace.getTracer("teste").startSpan("nada").isRecording()).toBe(false);
    } finally {
      await handle.shutdown();
      await sink.close();
    }
  });
});

describe("destino OTLP do Langfuse", () => {
  it("usa Bearer e o id do projeto quando LANGFUSE_PROJECT_ID existe", () => {
    const config = loadConfig({
      LANGFUSE_PUBLIC_KEY: "pk",
      LANGFUSE_SECRET_KEY: "sk",
      LANGFUSE_PROJECT_ID: "projeto-1",
      LANGFUSE_EXPORT: "otlp",
    });
    expect(langfuseOtlpTarget(config)).toEqual({
      url: "https://cloud.langfuse.com/api/public/otel/v1/traces",
      headers: {
        authorization: "Bearer sk",
        "langfuse-project-id": "projeto-1",
        "x-langfuse-ingestion-version": "4",
      },
    });
  });

  it("decide quem recebe o texto: collector pela convencao, Langfuse por LANGFUSE_SEND_CONTENT", () => {
    const base = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" };
    expect(exportTargets(loadConfig(base))).toMatchObject({ collectorContent: false, captureContent: false });
    expect(
      exportTargets(loadConfig({ ...base, OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY" })),
    ).toMatchObject({ collectorContent: true, captureContent: true });
    const langfuse = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_EXPORT: "otlp" };
    expect(exportTargets(loadConfig({ ...langfuse, LANGFUSE_SEND_CONTENT: "true" }))).toMatchObject({
      enabled: true,
      collectorContent: false,
      langfuseContent: true,
      captureContent: true,
    });
    // A captura da convenção não vale para o Langfuse, nem a do Langfuse para o collector.
    expect(
      exportTargets(loadConfig({ ...base, ...langfuse, OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY" })),
    ).toMatchObject({ collectorContent: true, langfuseContent: false });
  });
});

describe("exportadores", () => {
  function sampleSpans(): ReadableSpan[] {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const tracer = provider.getTracer("teste");
    tracer
      .startSpan("POST /v1/chat/completions", {
        kind: SpanKind.SERVER,
        attributes: { "gen_ai.usage.input_tokens": 3, "gen_ai.usage.output_tokens": 4, "gateway.cost_usd": 0.1 },
      })
      .end();
    tracer
      .startSpan("chat gpt-6-luna", {
        kind: SpanKind.CLIENT,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gateway.cost_usd": 0.002,
          "gen_ai.input.messages": "[]",
          "gen_ai.output.messages": "[]",
        },
      })
      .end();
    tracer
      .startSpan("chat claude", {
        kind: SpanKind.INTERNAL,
        attributes: { "gen_ai.operation.name": "chat", "gateway.attempt.outcome": "skipped_circuit_open" },
      })
      .end();
    return exporter.getFinishedSpans();
  }

  it("tira o conteudo sem mexer no span original", () => {
    const [server, attempt] = sampleSpans() as [ReadableSpan, ReadableSpan];
    expect(stripContent(server)).toBe(server);
    const stripped = stripContent(attempt);
    expect(stripped.attributes["gen_ai.input.messages"]).toBeUndefined();
    expect(stripped.attributes["gateway.cost_usd"]).toBe(0.002);
    expect(stripped.spanContext()).toEqual(attempt.spanContext());
    expect(attempt.attributes["gen_ai.input.messages"]).toBe("[]");
  });

  it("traduz os spans para os atributos do Langfuse", () => {
    const [server, attempt, skipped] = sampleSpans().map(langfuseTransform(false)) as [
      ReadableSpan,
      ReadableSpan,
      ReadableSpan,
    ];
    expect(server.attributes).toMatchObject({
      "langfuse.observation.type": "span",
      "langfuse.trace.name": "chat.completion",
      "langfuse.trace.tags": ["llm-gateway"],
    });
    // O Langfuse soma o uso das generations: no span do pedido ele contaria duas vezes.
    expect(server.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
    expect(attempt.attributes).toMatchObject({
      "langfuse.observation.type": "generation",
      "langfuse.observation.cost_details": JSON.stringify({ total: 0.002 }),
    });
    expect(attempt.attributes["gen_ai.output.messages"]).toBeUndefined();
    expect(skipped.attributes["langfuse.observation.type"]).toBe("span");
    const withContent = langfuseTransform(true)(sampleSpans()[1] as ReadableSpan);
    expect(withContent.attributes["gen_ai.input.messages"]).toBe("[]");
  });

  it("manda OTLP em JSON so com os cabecalhos dados e acusa falha do destino", async () => {
    const calls: Array<{ url: string; headers: Headers; body: string }> = [];
    let status = 200;
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
      if (status === 0) throw new Error("conexao recusada");
      return new Response("{}", { status });
    };
    const exporter = new FetchOtlpSpanExporter({
      url: "http://destino/v1/traces",
      headers: { authorization: "x" },
      fetchImpl,
    });
    const exportOnce = (spans: ReadableSpan[]) =>
      new Promise<ExportResult>((resolve) => exporter.export(spans, resolve));

    const ok = await exportOnce(sampleSpans());
    expect(ok.code).toBe(ExportResultCode.SUCCESS);
    expect(calls[0]?.headers.get("authorization")).toBe("x");
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0]?.body ?? "{}").resourceSpans).toHaveLength(1);

    status = 401;
    const rejected = await exportOnce(sampleSpans());
    expect(rejected.code).toBe(ExportResultCode.FAILED);
    expect(rejected.error?.message).toContain("HTTP 401");

    status = 0;
    const offline = await exportOnce(sampleSpans());
    expect(offline.error?.message).toBe("conexao recusada");

    status = 200;
    const transformed = new TransformingSpanExporter(exporter, langfuseTransform(false));
    await new Promise<ExportResult>((resolve) => transformed.export(sampleSpans(), resolve));
    expect(calls.at(-1)?.body).toContain("langfuse.observation.type");
    await transformed.forceFlush();
    await transformed.shutdown();
    const closed = await exportOnce(sampleSpans());
    expect(closed.code).toBe(ExportResultCode.FAILED);
  });
});

describe("convencoes semanticas", () => {
  it("da a cada falha de tentativa um error.type curto", () => {
    const http429 = new ProviderError("limite", {
      retryable: true,
      tripCircuit: true,
      statusCode: 429,
      provider: "openai",
    });
    expect(attemptErrorType(http429)).toBe("429");
    const timeout = new ProviderError("tempo", {
      retryable: true,
      tripCircuit: true,
      statusCode: 504,
      provider: "openai",
      errorType: "timeout",
    });
    expect(attemptErrorType(timeout)).toBe("timeout");
    expect(attemptErrorType(new GatewayError(499, "fechou", "api_error", "client_closed"))).toBe("client_closed");
    expect(attemptErrorType(new TypeError("quebrou"))).toBe("TypeError");
    expect(attemptErrorType("texto solto")).toBe("_OTHER");
    expect(errorMessage("texto solto")).toBe("texto solto");
  });

  it("usa os nomes de provedor da convencao", () => {
    expect(genAiProviderName("gemini")).toBe("gcp.gemini");
    expect(genAiProviderName("openai")).toBe("openai");
    expect(genAiProviderName("provedor-novo")).toBe("provedor-novo");
  });
});
