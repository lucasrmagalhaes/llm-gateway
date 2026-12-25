import { ProviderError } from "../errors.js";
import type { StreamEvent } from "../types.js";
import { type FetchImpl, httpError, safeJson, toProviderError } from "./http.js";

export interface SseMessage {
  event: string;
  data: string;
}

/** Interpreta um bloco de Server-Sent Events (as linhas entre duas linhas em branco). */
export function parseSseBlock(block: string): SseMessage | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(":")) continue; // comentário, usado como keep-alive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length === 0 ? null : { event, data: data.join("\n") };
}

/**
 * POST que lê a resposta como Server-Sent Events.
 * O tempo limite vale até o primeiro byte e, depois, entre um pedaço e o seguinte.
 * Sair do laço antes do fim (ou abortar o signal) cancela a chamada ao provedor.
 */
export async function* postSse(options: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  provider: string;
  fetchImpl: FetchImpl;
  signal?: AbortSignal;
}): AsyncGenerator<SseMessage> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (options.signal?.aborted) cancel();
  options.signal?.addEventListener("abort", cancel, { once: true });
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
  };

  try {
    armTimer();
    const response = await options.fetchImpl(options.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...options.headers },
      body: JSON.stringify(options.body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw httpError(options.provider, response.status, text ? safeJson(text) : null);
    }
    if (!response.body) {
      throw new ProviderError(`Provedor ${options.provider} respondeu sem corpo.`, {
        retryable: true,
        tripCircuit: true,
        statusCode: 502,
        provider: options.provider,
        errorType: "empty_response",
      });
    }

    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      armTimer();
      buffer += decoder.decode(chunk, { stream: true });
      for (
        let boundary = buffer.match(/\r?\n\r?\n/);
        boundary?.index !== undefined;
        boundary = buffer.match(/\r?\n\r?\n/)
      ) {
        const message = parseSseBlock(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (message) yield message;
      }
    }
    const last = parseSseBlock(buffer + decoder.decode());
    if (last) yield last;
  } catch (error) {
    throw toProviderError(error, options.provider, timedOut || undefined);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    controller.abort();
  }
}

/** Acumula o que os provedores informam ao longo do stream para montar o evento final. */
export class StreamTally {
  private chars = 0;
  finishReason: "stop" | "length" = "stop";
  promptTokens = 0;
  completionTokens: number | undefined;
  upstreamModel: string;

  constructor(fallbackModel: string) {
    this.upstreamModel = fallbackModel;
  }

  delta(text: string): StreamEvent {
    this.chars += text.length;
    return { type: "delta", text };
  }

  /** Sem contagem do provedor, estima 4 caracteres por token, como no caminho sem streaming. */
  done(): StreamEvent {
    return {
      type: "done",
      finishReason: this.finishReason,
      promptTokens: this.promptTokens,
      ...outputTokens(this.completionTokens, this.chars),
      upstreamModel: this.upstreamModel,
    };
  }
}

/**
 * Tokens de saída informados pelo provedor ou, sem eles, a estimativa de 4 caracteres por token, com
 * a marca que impede a telemetria de contá-la como uso do provedor.
 */
export function outputTokens(
  reported: unknown,
  chars: number,
): { completionTokens: number; completionTokensEstimated?: true } {
  if (typeof reported === "number" && Number.isFinite(reported)) return { completionTokens: reported };
  return { completionTokens: Math.max(1, Math.ceil(chars / 4)), completionTokensEstimated: true };
}

export function streamError(provider: string, message: string): ProviderError {
  return new ProviderError(message || `O provedor ${provider} interrompeu o stream.`, {
    retryable: true,
    tripCircuit: true,
    statusCode: 502,
    provider,
    errorType: "stream_error",
  });
}

/**
 * JSON de um evento SSE. A mensagem do erro do JSON.parse repete o começo do texto, que é a saída do
 * modelo antes dos guardrails, e ela iria ao cliente no quadro de erro. Aqui a mensagem é só do gateway.
 */
export function parseSseJson(provider: string, data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw streamError(provider, `O provedor ${provider} mandou um evento de stream que nao e JSON.`);
  }
}
