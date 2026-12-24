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
  guardrailMode: "off" | "redact" | "block";
  otelEndpoint: string;
  otelServiceName: string;
  langfusePublicKey: string;
  langfuseSecretKey: string;
  langfuseBaseUrl: string;
  langfuseSendContent: boolean;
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

function readNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, rule: NumberRule): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  const integer = rule.integer ?? true;
  const max = rule.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(parsed) || parsed < rule.min || parsed > max || (integer && !Number.isInteger(parsed))) {
    const kind = integer ? "um inteiro" : "um numero";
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

/** Chave de demonstração. Só entra sozinha fora de produção, quando GATEWAY_KEYS está vazio. */
export const DEMO_KEY = "sk-demo-lucas";

export function keyId(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

export function parseKeys(raw: string | undefined, nodeEnv: string): ApiKey[] {
  const trimmed = raw?.trim() ?? "";
  const value = trimmed || (nodeEnv === "production" ? "" : `${DEMO_KEY}:lucas:5:600`);
  if (!value) {
    throw new Error("GATEWAY_KEYS e obrigatorio quando NODE_ENV=production.");
  }

  const entries: Array<{ secret: string; userId: string; dailyBudgetUsd: number; rpm: number }> = [];
  if (value.startsWith("[")) {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error("GATEWAY_KEYS em JSON precisa ser uma lista.");
    for (const item of parsed) {
      if (!item || typeof item !== "object") throw new Error("Item de GATEWAY_KEYS invalido.");
      const record = item as Record<string, unknown>;
      entries.push({
        secret: String(record.key ?? record.secret ?? ""),
        userId: String(record.userId ?? ""),
        dailyBudgetUsd: Number(record.dailyBudgetUsd),
        rpm: Number(record.rpm),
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
        dailyBudgetUsd: Number(budget),
        rpm: Number(rpm),
      });
    }
  }

  return entries.map((entry) => {
    if (!entry.secret || !entry.userId) throw new Error("Chave e usuario sao obrigatorios em GATEWAY_KEYS.");
    if (!Number.isFinite(entry.dailyBudgetUsd) || entry.dailyBudgetUsd < 0) {
      throw new Error(`Orcamento invalido para a chave do usuario ${entry.userId}.`);
    }
    if (!Number.isInteger(entry.rpm) || entry.rpm <= 0) {
      throw new Error(`Pedidos por minuto invalidos para a chave do usuario ${entry.userId}.`);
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
    guardrailMode,
    otelEndpoint: read(env, "OTEL_EXPORTER_OTLP_ENDPOINT", ""),
    otelServiceName: read(env, "OTEL_SERVICE_NAME", "llm-gateway"),
    langfusePublicKey: read(env, "LANGFUSE_PUBLIC_KEY", ""),
    langfuseSecretKey: read(env, "LANGFUSE_SECRET_KEY", ""),
    langfuseBaseUrl: read(env, "LANGFUSE_BASE_URL", "https://cloud.langfuse.com"),
    langfuseSendContent: readBool(env, "LANGFUSE_SEND_CONTENT", false),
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
