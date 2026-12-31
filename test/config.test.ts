import { readFileSync } from "node:fs";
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
    ["MAX_INPUT_CHARS", "0"],
    ["MAX_INPUT_CHARS", "128001"],
    // Number() aceitaria estes, e o limite sairia diferente do que a pessoa leu.
    ["MAX_INPUT_CHARS", "0x10"],
    ["MAX_INPUT_CHARS", "1e5"],
    ["MAX_INPUT_CHARS", "32000.0"],
    ["MAX_INPUT_CHARS", "+32000"],
    ["PORT", "0b11"],
    ["SEMANTIC_THRESHOLD", "9e-1"],
    ["GUARDRAIL_MODE", "talvez"],
    ["EXACT_CACHE_ENABLED", "sim"],
  ])("recusa %s=%s", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });

  it("limita a entrada a 32 mil caracteres por padrao", () => {
    expect(loadConfig({}).maxInputChars).toBe(32_000);
    expect(loadConfig({ MAX_INPUT_CHARS: "128000" }).maxInputChars).toBe(128_000);
  });

  it("o Docker Compose repassa o limite de entrada, com o mesmo padrao", () => {
    const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
    expect(compose).toContain(`MAX_INPUT_CHARS: \${MAX_INPUT_CHARS:-${loadConfig({}).maxInputChars}}`);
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
    ["orcamento hexadecimal", "sk-segredo:ana:0x10:60"],
    ["orcamento com expoente", "sk-segredo:ana:1e3:60"],
    ["orcamento vazio", "sk-segredo:ana::60"],
    ["pedidos com expoente", "sk-segredo:ana:5:1e3"],
    ["pedidos com sinal", "sk-segredo:ana:5:+60"],
    ["pedidos com ponto", "sk-segredo:ana:5:60.0"],
    ["texto hexadecimal no JSON", '[{"key":"sk-segredo","userId":"ana","dailyBudgetUsd":"0x10","rpm":60}]'],
    ["nulo no JSON", '[{"key":"sk-segredo","userId":"ana","dailyBudgetUsd":null,"rpm":60}]'],
    ["JSON quebrado", '[{"key":sk-segredo}]'],
    ["JSON cortado", '[{"key":"sk-segredo"'],
  ])("recusa %s sem mostrar a chave", (_label, raw) => {
    expect(() => parseKeys(raw, "production")).toThrow(/GATEWAY_KEYS/);
    expect(() => parseKeys(raw, "production")).not.toThrow(/segredo|ana/);
  });

  it("aceita decimal com espacos em volta e numero escrito como texto no JSON", () => {
    expect(parseKeys("sk-a:ana: 0.5 : 60 ", "production")[0]).toMatchObject({ dailyBudgetUsd: 0.5, rpm: 60 });
    const json = '[{"key":"sk-a","userId":"ana","dailyBudgetUsd":"0.5","rpm":60}]';
    expect(parseKeys(json, "production")[0]).toMatchObject({ dailyBudgetUsd: 0.5, rpm: 60 });
  });

  it.each(["1e4", "0x2710", "+10000", "10000.0", "99"])(
    "OTEL_METRIC_EXPORT_INTERVAL=%s vira aviso e usa o padrao",
    (value) => {
      const env = { OTEL_METRIC_EXPORT_INTERVAL: value };
      const config = loadConfig(env);
      expect(config.otelMetricExportIntervalMs).toBe(60_000);
      expect(configWarnings(config, env)).toEqual([
        expect.stringContaining(`OTEL_METRIC_EXPORT_INTERVAL=${value} precisa ser um inteiro decimal`),
      ]);
    },
  );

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
    expect(configWarnings(config, {})).toEqual([]);
  });

  it.each([
    ["http://collector:4318", "http://collector:4318/v1/traces", "http://collector:4318/v1/metrics"],
    ["http://collector:4318/", "http://collector:4318/v1/traces", "http://collector:4318/v1/metrics"],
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

  it("com a URL antiga, terminada em /v1/traces, liga so os traces, como antes, e avisa", () => {
    const legacy = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/v1/traces/" };
    const config = loadConfig(legacy);
    expect(config.otelTracesEndpoint).toBe("http://collector:4318/v1/traces");
    expect(config.otelMetricsEndpoint).toBe("");
    expect(configWarnings(config, legacy)).toEqual([expect.stringContaining("liga so os traces, como antes")]);
    // As métricas ligam com a variável do sinal, sem aviso.
    const both = { ...legacy, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://collector:4318/v1/metrics" };
    expect(loadConfig(both).otelMetricsEndpoint).toBe("http://collector:4318/v1/metrics");
    expect(configWarnings(loadConfig(both), both)).toEqual([]);
    // Nem com as métricas desligadas de propósito.
    const off = { ...legacy, OTEL_METRICS_EXPORTER: "none" };
    expect(configWarnings(loadConfig(off), off)).toEqual([]);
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

  it("avisa que OTEL_LOG_LEVEL de depuracao imprime os spans no stderr, so com a telemetria ligada", () => {
    const warn = (env: Record<string, string>) => configWarnings(loadConfig(env), env);
    const collector = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" };
    for (const level of ["debug", "VERBOSE", "all"]) {
      expect(warn({ ...collector, OTEL_LOG_LEVEL: level })).toEqual([expect.stringContaining("spans inteiros")]);
    }
    expect(warn({ ...collector, OTEL_LOG_LEVEL: "info" })).toEqual([]);
    // Sem destino, o SDK nem liga.
    expect(warn({ OTEL_LOG_LEVEL: "debug" })).toEqual([]);
    // O Langfuse por OTLP também liga o SDK. Com OTEL_SDK_DISABLED=true, nenhum destino o liga.
    const langfuse = { LANGFUSE_SECRET_KEY: "sk", LANGFUSE_PROJECT_ID: "projeto-1", OTEL_LOG_LEVEL: "debug" };
    expect(warn(langfuse)).toEqual([expect.stringContaining("spans inteiros")]);
    const sdkOff = { OTEL_SDK_DISABLED: "true" };
    expect(warn({ ...collector, ...sdkOff, OTEL_LOG_LEVEL: "debug" })).toEqual([]);
    expect(warn({ ...langfuse, ...sdkOff })).toEqual([expect.stringContaining("OTEL_SDK_DISABLED=true desliga")]);
  });

  it("aceita LANGFUSE_EXPORT auto, ingestion ou otlp e recusa o resto", () => {
    expect(loadConfig({ LANGFUSE_EXPORT: "OTLP" }).langfuseExport).toBe("otlp");
    expect(loadConfig({ LANGFUSE_EXPORT: "ingestion" }).langfuseExport).toBe("ingestion");
    expect(() => loadConfig({ LANGFUSE_EXPORT: "grpc" })).toThrow(/LANGFUSE_EXPORT/);
  });

  it("com auto, vai por OTLP no Langfuse Cloud ou com o id do projeto, e pela ingestao no self-hosted", () => {
    const selfHosted = { LANGFUSE_BASE_URL: "http://langfuse.interno:3000" };
    // O host padrão é o do Cloud, que deixou de aceitar traces pela ingestão.
    expect(loadConfig({}).langfuseExport).toBe("otlp");
    expect(
      loadConfig({ LANGFUSE_EXPORT: "auto", LANGFUSE_BASE_URL: "https://us.cloud.langfuse.com" }).langfuseExport,
    ).toBe("otlp");
    expect(loadConfig(selfHosted).langfuseExport).toBe("ingestion");
    expect(loadConfig({ ...selfHosted, LANGFUSE_PROJECT_ID: "projeto-1" }).langfuseExport).toBe("otlp");
    expect(loadConfig({ ...selfHosted, LANGFUSE_EXPORT: "otlp" }).langfuseExport).toBe("otlp");
    expect(loadConfig({ LANGFUSE_EXPORT: "ingestion", LANGFUSE_PROJECT_ID: "projeto-1" }).langfuseExport).toBe(
      "ingestion",
    );
  });

  it("avisa na subida quando o Langfuse nao vai receber nada ou vai sem o caminho recomendado", () => {
    const warn = (env: Record<string, string>) => configWarnings(loadConfig(env), env);
    const keys = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" };
    const bearer = { LANGFUSE_SECRET_KEY: "sk", LANGFUSE_PROJECT_ID: "projeto-1" };
    // O caminho recomendado: Bearer com a chave secreta e o id do projeto, sem a chave pública.
    expect(warn(bearer)).toEqual([]);
    expect(warn({ ...bearer, LANGFUSE_PUBLIC_KEY: "pk" })).toEqual([]);
    // OTLP sem o id do projeto: Basic, que a documentação atual do Langfuse não cita.
    expect(warn(keys)).toEqual([expect.stringContaining("sem LANGFUSE_PROJECT_ID e usa Basic")]);
    expect(warn({ ...keys, LANGFUSE_EXPORT: "otlp" })).toEqual([expect.stringContaining("LANGFUSE_PROJECT_ID")]);
    // Chaves que não bastam para o caminho escolhido.
    expect(warn({ LANGFUSE_SECRET_KEY: "sk" })).toEqual([
      "O envio ao Langfuse por OTLP precisa de LANGFUSE_SECRET_KEY e LANGFUSE_PROJECT_ID. Nada vai ao Langfuse.",
    ]);
    expect(warn({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_PROJECT_ID: "projeto-1" })).toEqual([
      expect.stringContaining("precisa de LANGFUSE_SECRET_KEY"),
    ]);
    const selfHosted = { ...keys, LANGFUSE_BASE_URL: "http://langfuse.interno:3000", LANGFUSE_EXPORT: "ingestion" };
    expect(warn(selfHosted)).toEqual([]);
    expect(warn({ LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "http://langfuse.interno:3000" })).toEqual([
      expect.stringContaining("pela API de ingestao precisa de LANGFUSE_PUBLIC_KEY"),
    ]);
    // A ingestão escolhida à mão no host do Cloud.
    expect(warn({ ...keys, LANGFUSE_EXPORT: "ingestion" })).toEqual([
      expect.stringContaining("deixou de aceitar traces pela API de ingestao"),
    ]);
    const broken = { ...keys, LANGFUSE_BASE_URL: "langfuse.interno" };
    expect(warn(broken)).toEqual([expect.stringContaining("LANGFUSE_BASE_URL")]);
  });

  it("avisa que OTEL_SDK_DISABLED=true desliga tambem o Langfuse por OTLP, e nao a ingestao", () => {
    const warn = (env: Record<string, string>) => configWarnings(loadConfig(env), env);
    const sdkOff = { OTEL_SDK_DISABLED: "true" };
    const warning = "OTEL_SDK_DISABLED=true desliga tambem o envio ao Langfuse por OTLP. Nada vai ao Langfuse.";
    // O caminho recomendado ficava sem aviso, e as duas chaves no Cloud, com o aviso da Basic, que dava
    // a entender que o envio acontecia. Os dois passam a dizer que nada vai.
    expect(warn({ ...sdkOff, LANGFUSE_SECRET_KEY: "sk", LANGFUSE_PROJECT_ID: "projeto-1" })).toEqual([warning]);
    expect(warn({ ...sdkOff, LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" })).toEqual([warning]);
    expect(warn({ ...sdkOff, LANGFUSE_SECRET_KEY: "sk" })).toEqual([warning]);
    // A ingestão não passa pelo SDK e continua valendo.
    const ingestion = {
      ...sdkOff,
      LANGFUSE_PUBLIC_KEY: "pk",
      LANGFUSE_SECRET_KEY: "sk",
      LANGFUSE_BASE_URL: "http://langfuse.interno:3000",
      LANGFUSE_EXPORT: "ingestion",
    };
    expect(warn(ingestion)).toEqual([]);
  });

  it("avisa quando o auto escolhe a ingestao num self-hosted, que na v4 nao aceita mais traces por ela", () => {
    const warn = (env: Record<string, string>) => configWarnings(loadConfig(env), env);
    const selfHosted = {
      LANGFUSE_PUBLIC_KEY: "pk",
      LANGFUSE_SECRET_KEY: "sk",
      LANGFUSE_BASE_URL: "http://langfuse.interno:3000",
    };
    const hint = [expect.stringContaining("LANGFUSE_EXPORT=auto escolheu a API de ingestao")];
    expect(loadConfig(selfHosted).langfuseExport).toBe("ingestion");
    expect(warn(selfHosted)).toEqual(hint);
    expect(warn({ ...selfHosted, LANGFUSE_EXPORT: "AUTO" })).toEqual(hint);
    expect(warn(selfHosted)[0]).toContain("defina LANGFUSE_PROJECT_ID");
    // Escolhida à mão, como num self-hosted anterior à v3.22, que não tem OTLP, a ingestão não avisa.
    expect(warn({ ...selfHosted, LANGFUSE_EXPORT: "ingestion" })).toEqual([]);
    // Com o id do projeto, o auto vai por OTLP, com Bearer, também sem aviso.
    expect(warn({ ...selfHosted, LANGFUSE_PROJECT_ID: "projeto-1" })).toEqual([]);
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
