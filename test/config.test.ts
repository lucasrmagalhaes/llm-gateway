import { describe, expect, it } from "vitest";
import {
  authenticate,
  configWarnings,
  isLangfuseCloud,
  keyId,
  loadConfig,
  otlpSignalUrl,
  parseCaptureContent,
  parseKeys,
  secretsMatch,
} from "../src/config.js";

describe("configuracao", () => {
  it("usa padroes seguros fora de producao", () => {
    const config = loadConfig({});
    expect(config.port).toBe(8080);
    expect(config.host).toBe("127.0.0.1");
    expect(config.keys.map((key) => key.userId)).toEqual(["lucas"]);
    expect(config.exactCacheEnabled).toBe(true);
    expect(config.semanticCacheEnabled).toBe(false);
    expect(config.mockFallbackEnabled).toBe(true);
    expect(config.publicStats).toBe(true);
    expect(config.langfuseSendContent).toBe(false);
  });

  it("em producao exige chaves, fecha as metricas e tira o mock da reserva", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/GATEWAY_KEYS/);
    const config = loadConfig({ NODE_ENV: "production", GATEWAY_KEYS: "sk-a:ana:10:60" });
    expect(config.host).toBe("0.0.0.0");
    expect(config.publicStats).toBe(false);
    expect(config.mockFallbackEnabled).toBe(false);
  });

  it.each([
    ["PORT", "-1"],
    ["PORT", "70000"],
    ["PORT", "abc"],
    ["CIRCUIT_FAILURE_THRESHOLD", "0"],
    ["CIRCUIT_FAILURE_THRESHOLD", "1.5"],
    ["CACHE_TTL_SECONDS", "0"],
    ["SEMANTIC_THRESHOLD", "7"],
    ["SEMANTIC_THRESHOLD", "-0.1"],
    ["PROVIDER_TIMEOUT_MS", "0"],
    ["DEFAULT_MAX_TOKENS", "100000"],
    ["GUARDRAIL_MODE", "talvez"],
    ["EXACT_CACHE_ENABLED", "sim"],
  ])("recusa %s=%s", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });

  it("aceita limiar semantico fracionario", () => {
    expect(loadConfig({ SEMANTIC_THRESHOLD: "0.9" }).semanticThreshold).toBe(0.9);
  });
});

describe("chaves do gateway", () => {
  it("le o formato curto e o JSON", () => {
    const short = parseKeys("sk-a:ana:10:60, sk-b:bia:0.5:5", "production");
    expect(short).toMatchObject([
      { secret: "sk-a", userId: "ana", dailyBudgetUsd: 10, rpm: 60 },
      { secret: "sk-b", userId: "bia", dailyBudgetUsd: 0.5, rpm: 5 },
    ]);
    const json = parseKeys('[{"key":"sk-c","userId":"caio","dailyBudgetUsd":1,"rpm":2}]', "production");
    expect(json[0]).toMatchObject({ secret: "sk-c", userId: "caio", dailyBudgetUsd: 1, rpm: 2 });
  });

  it("identifica a chave por hash, sem guardar o segredo no id", () => {
    const [key] = parseKeys("sk-segredo:ana:1:1", "production");
    expect(key?.id).toBe(keyId("sk-segredo"));
    expect(key?.id).not.toContain("segredo");
  });

  it.each([
    ["formato incompleto", "sk-a:ana:10"],
    ["orcamento negativo", "sk-a:ana:-1:10"],
    ["rpm zero", "sk-a:ana:1:0"],
    ["rpm fracionario", "sk-a:ana:1:1.5"],
    ["usuario vazio", "sk-a::1:1"],
    ["JSON que nao e lista", '[{"key":"sk-a"}]'],
  ])("recusa %s", (_label, raw) => {
    expect(() => parseKeys(raw, "production")).toThrow();
  });

  it("autentica pelo cabecalho Bearer", () => {
    const keys = parseKeys("sk-a:ana:10:60", "production");
    expect(authenticate("Bearer sk-a", keys).userId).toBe("ana");
    expect(() => authenticate(undefined, keys)).toThrow(/Authorization/);
    expect(() => authenticate("Basic sk-a", keys)).toThrow(/Authorization/);
    expect(() => authenticate("Bearer sk-errada", keys)).toThrow(/invalida/);
    expect(secretsMatch("abc", "abc")).toBe(true);
    expect(secretsMatch("abc", "abd")).toBe(false);
    expect(secretsMatch("abc", "abcd")).toBe(false);
  });
});

describe("configuracao da observabilidade", () => {
  it("fica desligada sem variaveis", () => {
    const config = loadConfig({});
    expect(config.otelTracesEndpoint).toBe("");
    expect(config.otelMetricsEndpoint).toBe("");
    expect(config.otelCaptureContent).toBe("NO_CONTENT");
    expect(config.otelMetricExportIntervalMs).toBe(60_000);
    expect(config.otelLogLevel).toBe("warn");
    expect(config.langfuseExport).toBe("ingestion");
    expect(configWarnings(config, {})).toEqual([]);
  });

  it.each([
    ["http://collector:4318", "http://collector:4318/v1/traces", "http://collector:4318/v1/metrics"],
    ["http://collector:4318/", "http://collector:4318/v1/traces", "http://collector:4318/v1/metrics"],
    // Valor antigo: a URL completa dos traces, que o gateway usava como estava.
    ["http://collector:4318/v1/traces", "http://collector:4318/v1/traces", "http://collector:4318/v1/metrics"],
    [
      "https://otlp.exemplo/api/otlp",
      "https://otlp.exemplo/api/otlp/v1/traces",
      "https://otlp.exemplo/api/otlp/v1/metrics",
    ],
  ])("monta as URLs de cada sinal a partir de OTEL_EXPORTER_OTLP_ENDPOINT=%s", (endpoint, traces, metrics) => {
    const config = loadConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });
    expect(config.otelEndpoint).toBe(endpoint);
    expect(config.otelTracesEndpoint).toBe(traces);
    expect(config.otelMetricsEndpoint).toBe(metrics);
  });

  it("usa a variavel do sinal como esta e respeita os desligamentos padrao", () => {
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://traces:9999/custom",
    };
    expect(otlpSignalUrl(env, "traces")).toBe("http://traces:9999/custom");
    expect(otlpSignalUrl(env, "metrics")).toBe("http://collector:4318/v1/metrics");
    expect(otlpSignalUrl({ ...env, OTEL_METRICS_EXPORTER: "none" }, "metrics")).toBe("");
    expect(otlpSignalUrl({ ...env, OTEL_TRACES_EXPORTER: "console,otlp" }, "traces")).toBe("http://traces:9999/custom");
    expect(otlpSignalUrl({ ...env, OTEL_SDK_DISABLED: "TRUE" }, "traces")).toBe("");
    expect(otlpSignalUrl({ ...env, OTEL_SDK_DISABLED: "false" }, "traces")).toBe("http://traces:9999/custom");
  });

  it("le a captura de conteudo como a convencao: sem diferenca de maiusculas e NO_CONTENT no resto", () => {
    expect(parseCaptureContent("span_only")).toBe("SPAN_ONLY");
    expect(parseCaptureContent(" SPAN_AND_EVENT ")).toBe("SPAN_AND_EVENT");
    expect(parseCaptureContent("true")).toBe("NO_CONTENT");
    expect(parseCaptureContent(undefined)).toBe("NO_CONTENT");
  });

  it("variavel do OpenTelemetry com valor estranho vira aviso, e nao erro de partida", () => {
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "collector:4318",
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "ftp://metricas",
      OTEL_TRACES_EXPORTER: "zipkin",
      OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
      OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "sim",
      OTEL_LOG_LEVEL: "barulhento",
      OTEL_METRIC_EXPORT_INTERVAL: "10",
    };
    const config = loadConfig(env);
    expect(config.otelTracesEndpoint).toBe("");
    expect(config.otelMetricsEndpoint).toBe("");
    expect(config.otelCaptureContent).toBe("NO_CONTENT");
    expect(config.otelLogLevel).toBe("warn");
    expect(config.otelMetricExportIntervalMs).toBe(60_000);
    const warnings = configWarnings(config, env).join("\n");
    expect(warnings).toContain("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT nao e uma URL");
    expect(warnings).toContain("OTEL_TRACES_EXPORTER=zipkin");
    expect(warnings).toContain("grpc");
    expect(warnings).toContain("OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=sim");
    expect(warnings).toContain("OTEL_LOG_LEVEL=barulhento");
    expect(warnings).toContain("OTEL_METRIC_EXPORT_INTERVAL=10");
    // O endereço pode levar credencial, então não aparece no aviso.
    expect(warnings).not.toContain("ftp://metricas");
    const base = configWarnings(loadConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "collector:4318" }), {
      OTEL_EXPORTER_OTLP_ENDPOINT: "collector:4318",
    });
    expect(base).toEqual([
      "OTEL_EXPORTER_OTLP_ENDPOINT nao e uma URL http ou https. A exportacao OTLP desse sinal fica desligada.",
    ]);
  });

  it("avisa que EVENT_ONLY nao grava conteudo", () => {
    const env = { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "event_only" };
    const config = loadConfig(env);
    expect(config.otelCaptureContent).toBe("EVENT_ONLY");
    expect(configWarnings(config, env)).toEqual([expect.stringContaining("EVENT_ONLY nao tem efeito")]);
  });

  it("aceita LANGFUSE_EXPORT ingestion ou otlp e recusa o resto", () => {
    expect(loadConfig({ LANGFUSE_EXPORT: "OTLP" }).langfuseExport).toBe("otlp");
    expect(() => loadConfig({ LANGFUSE_EXPORT: "grpc" })).toThrow(/LANGFUSE_EXPORT/);
  });

  it("avisa quando o Langfuse Cloud ainda esta na API de ingestao", () => {
    const keys = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" };
    expect(configWarnings(loadConfig(keys), keys)).toEqual([expect.stringContaining("LANGFUSE_EXPORT=otlp")]);
    const otlp = { ...keys, LANGFUSE_EXPORT: "otlp" };
    expect(configWarnings(loadConfig(otlp), otlp)).toEqual([]);
    const selfHosted = { ...keys, LANGFUSE_BASE_URL: "http://langfuse.interno:3000" };
    expect(configWarnings(loadConfig(selfHosted), selfHosted)).toEqual([]);
    const broken = { ...keys, LANGFUSE_BASE_URL: "langfuse.interno" };
    expect(configWarnings(loadConfig(broken), broken)).toEqual([expect.stringContaining("LANGFUSE_BASE_URL")]);
  });

  it.each([
    ["https://cloud.langfuse.com", true],
    ["https://us.cloud.langfuse.com", true],
    ["https://hipaa.cloud.langfuse.com/", true],
    ["http://localhost:3000", false],
    ["https://cloud.langfuse.com.exemplo", false],
    ["nao e url", false],
  ])("reconhece %s como Langfuse Cloud: %s", (url, expected) => {
    expect(isLangfuseCloud(url)).toBe(expected);
  });
});
