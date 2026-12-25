import { classifyHttpStatus, ProviderError } from "../errors.js";
import type { ServerAddress } from "../types.js";

export type FetchImpl = typeof fetch;

/** Host e porta de uma URL de API, com a porta padrão do protocolo quando ela não aparece. */
export function serverOf(url: string): ServerAddress | undefined {
  try {
    const parsed = new URL(url);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : 443;
    return { address: parsed.hostname, port };
  } catch {
    return undefined;
  }
}

export async function postJson(options: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  provider: string;
  fetchImpl: FetchImpl;
}): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.fetchImpl(options.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify(options.body),
      signal: controller.signal,
    });
    const text = await response.text();
    const parsed: unknown = text ? safeJson(text) : null;
    if (!response.ok) throw httpError(options.provider, response.status, parsed);
    return parsed;
  } catch (error) {
    throw toProviderError(error, options.provider);
  } finally {
    clearTimeout(timer);
  }
}

export function httpError(provider: string, status: number, payload: unknown): ProviderError {
  const flags =
    status === 400 && isFailedGeneration(payload)
      ? { retryable: true, tripCircuit: false }
      : classifyHttpStatus(status);
  const message = extractMessage(payload) || `Provedor ${provider} respondeu HTTP ${status}.`;
  return new ProviderError(message, { ...flags, statusCode: status, provider });
}

/**
 * A Groq manda `failed_generation` quando o modelo errou a chamada de ferramenta. O pedido estava certo e o
 * provedor está de pé, então vale tentar a reserva sem contar para o disjuntor. O formato varia: objeto ou texto.
 */
export function isFailedGeneration(payload: unknown): boolean {
  return (asRecord(asRecord(payload).error).failed_generation ?? null) !== null;
}

/** Erro de rede ou de tempo esgotado vira falha que abre o disjuntor e permite fallback. */
export function toProviderError(error: unknown, provider: string, timedOut?: boolean): ProviderError {
  if (error instanceof ProviderError) return error;
  const aborted = timedOut ?? (error instanceof Error && error.name === "AbortError");
  return new ProviderError(
    aborted ? `Tempo esgotado no provedor ${provider}.` : `Falha de rede no provedor ${provider}.`,
    {
      retryable: true,
      tripCircuit: true,
      statusCode: aborted ? 504 : 502,
      provider,
      errorType: aborted ? "timeout" : "network_error",
    },
  );
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function extractMessage(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  if (typeof record.error === "object" && record.error && "message" in record.error) {
    return String((record.error as { message?: unknown }).message ?? "");
  }
  if (typeof record.message === "string") return record.message;
  return "";
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  return value as Record<string, unknown>;
}
