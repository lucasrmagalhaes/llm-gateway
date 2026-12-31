import { createHash, timingSafeEqual } from "node:crypto";
import { DEFAULT_SEMANTIC_THRESHOLD } from "./cache/embeddings.js";
import type { ApiKey } from "./types.js";

export interface AppConfig {
  host: string;
  port: number;
  nodeEnv: string;
  logLevel: string;
  redisUrl: string;
  /** Arquivo JSON opcional com modelos que substituem ou completam o catálogo padrão. */
  catalogFile: string;
  keys: ApiKey[];
  publicStats: boolean;
  circuitFailureThreshold: number;
  circuitResetMs: number;
  cacheTtlSeconds: number;
  exactCacheEnabled: boolean;
  semanticCacheEnabled: boolean;
  semanticThreshold: number;
  semanticMaxEntries: number;
  mockLatencyMs: number;
  /** Permite o mock como última reserva de um modelo real. Desligado por padrão em produção. */
  mockFallbackEnabled: boolean;
  providerTimeoutMs: number;
  defaultMaxTokens: number;
  /** Limite de caracteres das mensagens e das definições de ferramenta e de formato, somadas. */
  maxInputChars: number;
  guardrailMode: "off" | "redact" | "block";
  /** Valor bruto de OTEL_EXPORTER_OTLP_ENDPOINT. As URLs de cada sinal ficam nos dois campos abaixo. */
  otelEndpoint: string;
  /** URL OTLP/HTTP dos traces. Vazio quando a exportação de traces para um collector está desligada. */
  otelTracesEndpoint: string;
  /** URL OTLP/HTTP das métricas. Vazio quando a exportação de métricas está desligada. */
  otelMetricsEndpoint: string;
  otelServiceName: string;
  /** OTEL_SDK_DISABLED=true: nenhum sinal sai pelo SDK, nem o OTLP do Langfuse. */
  otelSdkDisabled: boolean;
  otelMetricExportIntervalMs: number;
  /** OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT. Só SPAN_ONLY e SPAN_AND_EVENT põem texto nos spans. */
  otelCaptureContent: CaptureContent;
  /** Nível do log interno do SDK (OTEL_LOG_LEVEL), em minúsculas. */
  otelLogLevel: string;
  langfusePublicKey: string;
  langfuseSecretKey: string;
  langfuseBaseUrl: string;
  langfuseSendContent: boolean;
  /**
   * Como os traces chegam ao Langfuse: por OTLP ou pela API de ingestão. O `auto` de LANGFUSE_EXPORT
   * (padrão) já vem resolvido: OTLP no Langfuse Cloud, que não aceita mais traces pela ingestão, ou
   * com LANGFUSE_PROJECT_ID, e a ingestão no self-hosted sem ele.
   */
  langfuseExport: "ingestion" | "otlp";
  /** Id do projeto: com ele, o OTLP usa Bearer com a chave secreta, como na documentação atual do Langfuse. */
  langfuseProjectId: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  anthropicApiKey: string;
  geminiApiKey: string;
  groqApiKey: string;
  groqBaseUrl: string;
  deepseekApiKey: string;
  deepseekBaseUrl: string;
}

function read(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") return fallback;
  return value.trim();
}

interface NumberRule {
  min: number;
  max?: number;
  integer?: boolean;
}

/**
 * Number() também lê 0x10 como 16 e 1e5 como 100000. Quem escreve isso num limite merece um erro, e não um palpite.
 * O que não é decimal vira NaN.
 */
function parseDecimal(raw: string, integer: boolean): number {
  const text = raw.trim();
  return (integer ? /^\d+$/ : /^\d*\.?\d+$/).test(text) ? Number(text) : Number.NaN;
}

function readNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, rule: NumberRule): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const integer = rule.integer ?? true;
  const parsed = parseDecimal(raw, integer);
  const max = rule.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(parsed) || parsed < rule.min || parsed > max) {
    const kind = integer ? "um inteiro decimal" : "um numero decimal";
    const range = rule.max === undefined ? `maior ou igual a ${rule.min}` : `entre ${rule.min} e ${rule.max}`;
    throw new Error(`Variavel ${name} precisa ser ${kind} ${range}. Recebido: ${raw}.`);
  }
  return parsed;
}

function readBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`Variavel ${name} precisa ser true ou false.`);
}

function readChoice<T extends string>(env: NodeJS.ProcessEnv, name: string, fallback: T, allowed: readonly T[]): T {
  const value = read(env, name, fallback).toLowerCase();
  const found = allowed.find((option) => option === value);
  if (found === undefined) throw new Error(`Variavel ${name} aceita ${allowed.join(", ")}. Recebido: ${value}.`);
  return found;
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export type CaptureContent = "NO_CONTENT" | "SPAN_ONLY" | "EVENT_ONLY" | "SPAN_AND_EVENT";

const CAPTURE_VALUES: CaptureContent[] = ["NO_CONTENT", "SPAN_ONLY", "EVENT_ONLY", "SPAN_AND_EVENT"];

/*
 * Variáveis padrão do OpenTelemetry costumam valer para o ambiente inteiro (um operador do
 * Kubernetes, por exemplo), e observabilidade não pode derrubar o gateway. Por isso, nelas, valor que
 * o gateway não entende desliga o recurso ou volta ao padrão e vira aviso na partida (configWarnings),
 * em vez de erro de configuração como nas variáveis do próprio gateway.
 */

/**
 * OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT, como a convenção GenAI define: sem diferença de
 * maiúsculas e, com valor desconhecido, NO_CONTENT. Por ser a opção de privacidade, valor errado
 * nunca liga a captura.
 */
export function parseCaptureContent(raw: string | undefined): CaptureContent {
  const value = raw?.trim().toUpperCase() ?? "";
  return CAPTURE_VALUES.find((option) => option === value) ?? "NO_CONTENT";
}

const OTEL_LOG_LEVELS = ["none", "error", "warn", "info", "debug", "verbose", "all"];

/** OTEL_LOG_LEVEL, sem diferença de maiúsculas. Valor desconhecido fica em warn. */
function parseOtelLogLevel(raw: string | undefined): string {
  const value = raw?.trim().toLowerCase() ?? "";
  return OTEL_LOG_LEVELS.includes(value) ? value : "warn";
}

const DEFAULT_METRIC_INTERVAL_MS = 60_000;

function parseMetricInterval(raw: string | undefined): number {
  const value = parseDecimal(raw ?? "", true);
  return value >= 100 ? value : DEFAULT_METRIC_INTERVAL_MS;
}

function otelFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  return read(env, name, "false").toLowerCase() === "true";
}

/** OTEL_TRACES_EXPORTER e OTEL_METRICS_EXPORTER aceitam lista. O gateway só exporta por otlp. */
function exporterList(env: NodeJS.ProcessEnv, name: string): string[] {
  return read(env, name, "otlp")
    .toLowerCase()
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

const LEGACY_TRACES_PATH = "/v1/traces";

/**
 * URL de um sinal e, se uma variável foi ignorada, o problema. `notice` é um aviso que vai ao log
 * como está.
 */
function signalEndpoint(
  env: NodeJS.ProcessEnv,
  signal: "traces" | "metrics",
): { url: string; problem?: string; notice?: string } {
  if (otelFlag(env, "OTEL_SDK_DISABLED")) return { url: "" };
  if (!exporterList(env, signal === "traces" ? "OTEL_TRACES_EXPORTER" : "OTEL_METRICS_EXPORTER").includes("otlp")) {
    return { url: "" };
  }
  const specificVar = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`;
  const specific = read(env, specificVar, "");
  if (specific) {
    // O valor não entra no aviso: uma URL pode levar credencial.
    return isHttpUrl(specific)
      ? { url: specific }
      : { url: "", problem: `${specificVar} nao e uma URL http ou https.` };
  }
  const base = read(env, "OTEL_EXPORTER_OTLP_ENDPOINT", "");
  if (!base) return { url: "" };
  if (!isHttpUrl(base)) return { url: "", problem: "OTEL_EXPORTER_OTLP_ENDPOINT nao e uma URL http ou https." };
  const trimmed = base.replace(/\/+$/, "");
  if (trimmed.endsWith(LEGACY_TRACES_PATH)) {
    // A forma antiga só ligava os traces. Ligar as métricas também mandaria um sinal novo sem pedido.
    if (signal === "traces") return { url: trimmed };
    return {
      url: "",
      notice:
        "OTEL_EXPORTER_OTLP_ENDPOINT termina em /v1/traces, a forma antiga, e liga so os traces, como antes. Para exportar tambem as metricas, use a base, sem /v1/traces, ou OTEL_EXPORTER_OTLP_METRICS_ENDPOINT.",
    };
  }
  return { url: `${trimmed}/v1/${signal}` };
}

/**
 * URL OTLP/HTTP de um sinal. A variável do sinal (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
 * OTEL_EXPORTER_OTLP_METRICS_ENDPOINT) vale como está. A geral, OTEL_EXPORTER_OTLP_ENDPOINT, é a base
 * e ganha /v1/traces ou /v1/metrics, como na especificação. Até esta versão o gateway mandava os
 * traces direto para o valor da geral, então quem configurou a URL completa terminada em /v1/traces
 * continua como estava: só os traces saem, para essa URL, e um aviso explica como ligar as métricas.
 * Vazio quando o sinal está desligado: sem endpoint, com OTEL_SDK_DISABLED=true, sem otlp em
 * OTEL_TRACES_EXPORTER/OTEL_METRICS_EXPORTER ou com uma URL inválida.
 */
export function otlpSignalUrl(env: NodeJS.ProcessEnv, signal: "traces" | "metrics"): string {
  return signalEndpoint(env, signal).url;
}

const DEFAULT_LANGFUSE_URL = "https://cloud.langfuse.com";

/** LANGFUSE_EXPORT, com o `auto` resolvido. */
function readLangfuseExport(env: NodeJS.ProcessEnv): "ingestion" | "otlp" {
  const choice = readChoice(env, "LANGFUSE_EXPORT", "auto", ["auto", "ingestion", "otlp"]);
  if (choice !== "auto") return choice;
  const cloud = isLangfuseCloud(read(env, "LANGFUSE_BASE_URL", DEFAULT_LANGFUSE_URL));
  return cloud || read(env, "LANGFUSE_PROJECT_ID", "") ? "otlp" : "ingestion";
}

/**
 * O caminho escolhido do Langfuse tem as chaves de que precisa: a ingestão e o OTLP sem id do projeto
 * (Basic) pedem as duas; o OTLP com o id do projeto (Bearer), só a secreta.
 */
export function langfuseReady(config: AppConfig): boolean {
  if (!config.langfuseSecretKey) return false;
  if (config.langfuseExport === "otlp" && config.langfuseProjectId) return true;
  return Boolean(config.langfusePublicKey);
}

/**
 * Os traces vão ao Langfuse por OTLP: o caminho escolhido é o OTLP, as chaves bastam e o SDK está
 * ligado. OTEL_SDK_DISABLED=true desliga o SDK inteiro, e esse envio passa por ele.
 */
export function langfuseOtlpOn(config: AppConfig): boolean {
  return config.langfuseExport === "otlp" && !config.otelSdkDisabled && langfuseReady(config);
}

/** Hosts do Langfuse Cloud: cloud.langfuse.com e as regiões, como us.cloud.langfuse.com. */
export function isLangfuseCloud(baseUrl: string): boolean {
  if (!isHttpUrl(baseUrl)) return false;
  const host = new URL(baseUrl).hostname;
  return host === "cloud.langfuse.com" || host.endsWith(".cloud.langfuse.com");
}

/**
 * Avisos que não impedem a partida: variáveis do OpenTelemetry ignoradas e um envio ao Langfuse que
 * não vai acontecer ou que pode não chegar, como o da API de ingestão no Langfuse Cloud, que deixou de
 * aceitar traces por ela, ou num self-hosted v4.
 */
export function configWarnings(config: AppConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings = new Set<string>();
  for (const signal of ["traces", "metrics"] as const) {
    const { problem, notice } = signalEndpoint(env, signal);
    if (problem) warnings.add(`${problem} A exportacao OTLP desse sinal fica desligada.`);
    if (notice) warnings.add(notice);
  }
  for (const name of ["OTEL_TRACES_EXPORTER", "OTEL_METRICS_EXPORTER"]) {
    const unsupported = exporterList(env, name).filter((item) => item !== "otlp" && item !== "none");
    if (unsupported.length > 0)
      warnings.add(`${name}=${unsupported.join(",")} nao e suportado. O gateway exporta so por otlp.`);
  }
  if (read(env, "OTEL_EXPORTER_OTLP_PROTOCOL", "").toLowerCase() === "grpc") {
    warnings.add("OTEL_EXPORTER_OTLP_PROTOCOL=grpc nao e suportado. O gateway exporta por OTLP/HTTP, na porta 4318.");
  }
  const capture = read(env, "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT", "");
  if (capture && capture.toUpperCase() !== config.otelCaptureContent) {
    warnings.add(
      `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=${capture} nao e um valor da convencao. Conteudo fica de fora.`,
    );
  }
  if (config.otelCaptureContent === "EVENT_ONLY") {
    warnings.add(
      "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=EVENT_ONLY nao tem efeito: o gateway grava conteudo so em spans.",
    );
  }
  const logLevel = read(env, "OTEL_LOG_LEVEL", "");
  if (logLevel && logLevel.toLowerCase() !== config.otelLogLevel) {
    warnings.add(`OTEL_LOG_LEVEL=${logLevel} nao e um nivel conhecido. Usando warn.`);
  }
  // Os mesmos destinos que ligam o SDK em exportTargets. Com OTEL_SDK_DISABLED=true, nenhum.
  const telemetryOn = config.otelTracesEndpoint || config.otelMetricsEndpoint || langfuseOtlpOn(config);
  if (telemetryOn && ["debug", "verbose", "all"].includes(config.otelLogLevel)) {
    warnings.add(
      `OTEL_LOG_LEVEL=${config.otelLogLevel} faz o SDK imprimir no stderr os spans inteiros, com user.id e, com a captura ligada, prompt e resposta. Use so para depuracao local.`,
    );
  }
  const interval = read(env, "OTEL_METRIC_EXPORT_INTERVAL", "");
  if (interval && parseDecimal(interval, true) !== config.otelMetricExportIntervalMs) {
    warnings.add(
      `OTEL_METRIC_EXPORT_INTERVAL=${interval} precisa ser um inteiro decimal a partir de 100. Usando 60000.`,
    );
  }
  if (config.langfusePublicKey || config.langfuseSecretKey || config.langfuseProjectId) {
    const otlp = config.langfuseExport === "otlp";
    if (otlp && config.otelSdkDisabled) {
      // Com o SDK desligado, nada vai ao Langfuse por OTLP, e os outros avisos dele não valem.
      warnings.add("OTEL_SDK_DISABLED=true desliga tambem o envio ao Langfuse por OTLP. Nada vai ao Langfuse.");
    } else if (!langfuseReady(config)) {
      warnings.add(
        otlp
          ? "O envio ao Langfuse por OTLP precisa de LANGFUSE_SECRET_KEY e LANGFUSE_PROJECT_ID. Nada vai ao Langfuse."
          : "O envio ao Langfuse pela API de ingestao precisa de LANGFUSE_PUBLIC_KEY e LANGFUSE_SECRET_KEY. Nada vai ao Langfuse.",
      );
    } else if (!isHttpUrl(config.langfuseBaseUrl)) {
      warnings.add("LANGFUSE_BASE_URL nao e uma URL http ou https. O envio ao Langfuse vai falhar.");
    } else if (!otlp && isLangfuseCloud(config.langfuseBaseUrl)) {
      warnings.add(
        "O Langfuse Cloud deixou de aceitar traces pela API de ingestao em 16/11/2026. Use LANGFUSE_EXPORT=otlp com LANGFUSE_PROJECT_ID.",
      );
    } else if (!otlp && read(env, "LANGFUSE_EXPORT", "auto").toLowerCase() === "auto") {
      // A ingestão que o próprio auto escolheu, no self-hosted sem o id do projeto. Na v4, no modo de
      // escrita padrão, ela responde 207 e recusa cada trace, e nada indica a falha no log do gateway.
      warnings.add(
        "O Langfuse self-hosted esta sem LANGFUSE_PROJECT_ID, entao LANGFUSE_EXPORT=auto escolheu a API de ingestao, que o self-hosted v4 recusa no modo de escrita padrao (events_only). Na v4, defina LANGFUSE_PROJECT_ID para enviar por OTLP. Para manter a ingestao, como num self-hosted anterior a v3.22, que nao tem OTLP, defina LANGFUSE_EXPORT=ingestion, e este aviso some.",
      );
    } else if (otlp && !config.langfuseProjectId) {
      warnings.add(
        "O envio ao Langfuse por OTLP esta sem LANGFUSE_PROJECT_ID e usa Basic com as duas chaves, que a documentacao atual do Langfuse nao cita. Defina LANGFUSE_PROJECT_ID para usar Bearer com o id do projeto.",
      );
    }
  }
  return [...warnings];
}

/** Chave de demonstração. Só entra sozinha fora de produção, quando GATEWAY_KEYS está vazio. */
export const DEMO_KEY = "sk-demo-lucas";

export function keyId(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

/** No JSON o valor pode ser número ou texto. O texto segue a mesma regra das outras variáveis. */
function keyNumber(value: unknown, integer: boolean): number {
  if (typeof value === "string") return parseDecimal(value, integer);
  return typeof value === "number" ? value : Number.NaN;
}

/** O erro do JSON.parse repete um trecho do texto, que aqui tem as chaves. */
function parseKeysJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("GATEWAY_KEYS comeca com [ mas nao e um JSON valido.");
  }
}

/** Nenhum erro daqui mostra a chave nem o usuário: com os campos fora de ordem, um pode estar no lugar do outro. */
export function parseKeys(raw: string | undefined, nodeEnv: string): ApiKey[] {
  const trimmed = raw?.trim() ?? "";
  const value = trimmed || (nodeEnv === "production" ? "" : `${DEMO_KEY}:lucas:5:600`);
  if (!value) {
    throw new Error("GATEWAY_KEYS e obrigatorio quando NODE_ENV=production.");
  }

  const entries: Array<{ secret: string; userId: string; dailyBudgetUsd: number; rpm: number }> = [];
  if (value.startsWith("[")) {
    const parsed = parseKeysJson(value);
    if (!Array.isArray(parsed)) throw new Error("GATEWAY_KEYS em JSON precisa ser uma lista.");
    for (const item of parsed) {
      if (!item || typeof item !== "object") throw new Error("Item de GATEWAY_KEYS invalido.");
      const record = item as Record<string, unknown>;
      entries.push({
        secret: String(record.key ?? record.secret ?? ""),
        userId: String(record.userId ?? ""),
        dailyBudgetUsd: keyNumber(record.dailyBudgetUsd, false),
        rpm: keyNumber(record.rpm, true),
      });
    }
  } else {
    for (const part of value.split(",")) {
      const bits = part.trim().split(":");
      if (bits.length !== 4) {
        throw new Error(
          "GATEWAY_KEYS usa o formato secret:usuario:orcamentoDiarioUsd:pedidosPorMinuto, separado por virgula.",
        );
      }
      const [secret, userId, budget, rpm] = bits;
      entries.push({
        secret: secret ?? "",
        userId: userId ?? "",
        dailyBudgetUsd: keyNumber(budget, false),
        rpm: keyNumber(rpm, true),
      });
    }
  }

  return entries.map((entry, index) => {
    if (!entry.secret || !entry.userId) throw new Error("Chave e usuario sao obrigatorios em GATEWAY_KEYS.");
    if (!Number.isFinite(entry.dailyBudgetUsd) || entry.dailyBudgetUsd < 0) {
      throw new Error(
        `Orcamento invalido na chave ${index + 1} de GATEWAY_KEYS: use um numero decimal, como 5 ou 0.5.`,
      );
    }
    if (!Number.isInteger(entry.rpm) || entry.rpm <= 0) {
      throw new Error(
        `Pedidos por minuto invalidos na chave ${index + 1} de GATEWAY_KEYS: use um inteiro decimal, como 60.`,
      );
    }
    return {
      id: keyId(entry.secret),
      secret: entry.secret,
      userId: entry.userId,
      dailyBudgetUsd: entry.dailyBudgetUsd,
      rpm: entry.rpm,
    };
  });
}

export function secretsMatch(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function authenticate(authorization: string | undefined, keys: ApiKey[]): ApiKey {
  if (!authorization?.startsWith("Bearer ")) {
    const error = new Error("Informe a chave no cabecalho Authorization: Bearer.");
    error.name = "AuthMissing";
    throw error;
  }
  const token = authorization.slice("Bearer ".length).trim();
  const found = keys.find((key) => secretsMatch(key.secret, token));
  if (!found) {
    const error = new Error("Chave de API invalida.");
    error.name = "AuthInvalid";
    throw error;
  }
  return found;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = read(env, "NODE_ENV", "development");
  const guardrailMode = read(env, "GUARDRAIL_MODE", "redact");
  if (guardrailMode !== "off" && guardrailMode !== "redact" && guardrailMode !== "block") {
    throw new Error("GUARDRAIL_MODE precisa ser off, redact ou block.");
  }

  return {
    // Fora de produção a chave de demonstração é pública, então o padrão é escutar só na própria máquina.
    host: read(env, "HOST", nodeEnv === "production" ? "0.0.0.0" : "127.0.0.1"),
    port: readNumber(env, "PORT", 8080, { min: 0, max: 65535 }),
    nodeEnv,
    logLevel: read(env, "LOG_LEVEL", "info"),
    redisUrl: read(env, "REDIS_URL", ""),
    catalogFile: read(env, "GATEWAY_CATALOG_FILE", ""),
    keys: parseKeys(env.GATEWAY_KEYS, nodeEnv),
    publicStats: readBool(env, "GATEWAY_PUBLIC_STATS", nodeEnv !== "production"),
    circuitFailureThreshold: readNumber(env, "CIRCUIT_FAILURE_THRESHOLD", 5, { min: 1 }),
    circuitResetMs: readNumber(env, "CIRCUIT_RESET_MS", 30_000, { min: 1 }),
    cacheTtlSeconds: readNumber(env, "CACHE_TTL_SECONDS", 600, { min: 1 }),
    exactCacheEnabled: readBool(env, "EXACT_CACHE_ENABLED", true),
    semanticCacheEnabled: readBool(env, "SEMANTIC_CACHE_ENABLED", false),
    semanticThreshold: readNumber(env, "SEMANTIC_THRESHOLD", DEFAULT_SEMANTIC_THRESHOLD, {
      min: 0,
      max: 1,
      integer: false,
    }),
    semanticMaxEntries: readNumber(env, "SEMANTIC_MAX_ENTRIES", 2000, { min: 1 }),
    mockLatencyMs: readNumber(env, "MOCK_LATENCY_MS", 25, { min: 0 }),
    mockFallbackEnabled: readBool(env, "MOCK_FALLBACK_ENABLED", nodeEnv !== "production"),
    providerTimeoutMs: readNumber(env, "PROVIDER_TIMEOUT_MS", 20_000, { min: 1 }),
    defaultMaxTokens: readNumber(env, "DEFAULT_MAX_TOKENS", 256, { min: 1, max: 8192 }),
    maxInputChars: readNumber(env, "MAX_INPUT_CHARS", 32_000, { min: 1, max: 128_000 }),
    guardrailMode,
    otelEndpoint: read(env, "OTEL_EXPORTER_OTLP_ENDPOINT", ""),
    otelTracesEndpoint: otlpSignalUrl(env, "traces"),
    otelMetricsEndpoint: otlpSignalUrl(env, "metrics"),
    otelServiceName: read(env, "OTEL_SERVICE_NAME", "llm-gateway"),
    otelSdkDisabled: otelFlag(env, "OTEL_SDK_DISABLED"),
    otelMetricExportIntervalMs: parseMetricInterval(env.OTEL_METRIC_EXPORT_INTERVAL),
    otelCaptureContent: parseCaptureContent(env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT),
    otelLogLevel: parseOtelLogLevel(env.OTEL_LOG_LEVEL),
    langfusePublicKey: read(env, "LANGFUSE_PUBLIC_KEY", ""),
    langfuseSecretKey: read(env, "LANGFUSE_SECRET_KEY", ""),
    langfuseBaseUrl: read(env, "LANGFUSE_BASE_URL", DEFAULT_LANGFUSE_URL),
    langfuseSendContent: readBool(env, "LANGFUSE_SEND_CONTENT", false),
    langfuseExport: readLangfuseExport(env),
    langfuseProjectId: read(env, "LANGFUSE_PROJECT_ID", ""),
    openaiApiKey: read(env, "OPENAI_API_KEY", ""),
    openaiBaseUrl: read(env, "OPENAI_BASE_URL", "https://api.openai.com/v1"),
    anthropicApiKey: read(env, "ANTHROPIC_API_KEY", ""),
    geminiApiKey: read(env, "GEMINI_API_KEY", ""),
    groqApiKey: read(env, "GROQ_API_KEY", ""),
    groqBaseUrl: read(env, "GROQ_BASE_URL", "https://api.groq.com/openai/v1"),
    deepseekApiKey: read(env, "DEEPSEEK_API_KEY", ""),
    // A base oficial da DeepSeek nao tem /v1. O adaptador acrescenta /chat/completions.
    deepseekBaseUrl: read(env, "DEEPSEEK_BASE_URL", "https://api.deepseek.com"),
  };
}
