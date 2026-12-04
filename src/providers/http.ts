import { classifyHttpStatus, ProviderError } from "../errors.js";

export type FetchImpl = typeof fetch;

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
    if (!response.ok) {
      const flags = classifyHttpStatus(response.status);
      const message = extractMessage(parsed) || `Provedor ${options.provider} respondeu HTTP ${response.status}.`;
      throw new ProviderError(message, {
        retryable: flags.retryable,
        tripCircuit: flags.tripCircuit,
        statusCode: response.status,
        provider: options.provider,
      });
    }
    return parsed;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    const aborted = error instanceof Error && error.name === "AbortError";
    throw new ProviderError(
      aborted ? `Tempo esgotado no provedor ${options.provider}.` : `Falha de rede no provedor ${options.provider}.`,
      {
        retryable: true,
        tripCircuit: true,
        statusCode: aborted ? 504 : 502,
        provider: options.provider,
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractMessage(payload: unknown): string {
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
