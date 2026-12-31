import { randomUUID } from "node:crypto";
import { ProviderError } from "../errors.js";
import type { FinishReason, ProviderState, StreamEvent, TokenUsage } from "../types.js";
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
  /** Tamanho dos argumentos recebidos de cada chamada, na ordem em que elas começaram. */
  private readonly toolChars: number[] = [];
  /** Motivo de parada informado pelo provedor. Ausente enquanto ele não avisa que terminou. */
  finishReason: FinishReason | undefined;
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

  toolStart(call: { id?: unknown; name: string; state?: ProviderState }): StreamEvent & { type: "tool_start" } {
    this.chars += call.name.length;
    const index = this.toolChars.push(0) - 1;
    return {
      type: "tool_start",
      index,
      id: toolCallId(call.id),
      name: call.name,
      ...(call.state ? { state: call.state } : {}),
    };
  }

  toolArguments(index: number, text: string): StreamEvent {
    this.chars += text.length;
    this.toolChars[index] = (this.toolChars[index] ?? 0) + text.length;
    return { type: "tool_arguments", index, text };
  }

  /**
   * Fim do stream. Sem motivo de parada, a resposta pode estar cortada: entregá-la como pronta enganaria o
   * cliente, gravaria um texto pela metade no cache ou o faria executar uma chamada incompleta. Por isso é
   * falha do provedor, com o uso que ele chegou a informar.
   *
   * Uma chamada sem nenhum fragmento não tem argumentos: o cliente espera JSON, então recebe "{}". Sem contagem do
   * provedor, os tokens de saída são estimados em 4 caracteres por token, como no caminho sem streaming.
   */
  *finish(provider: string): Generator<StreamEvent> {
    const { promptTokens } = this;
    if (!this.finishReason) {
      const { completionTokens } = outputTokens(this.completionTokens, this.chars);
      const usage = promptTokens > 0 ? { promptTokens, completionTokens } : undefined;
      throw streamError(provider, {
        message: `O provedor ${provider} encerrou o stream antes do fim da resposta.`,
        usage,
      });
    }
    for (const [index, chars] of this.toolChars.entries()) {
      if (chars === 0) yield this.toolArguments(index, "{}");
    }
    yield {
      type: "done",
      finishReason: finishWithTools(this.finishReason, this.toolChars.length > 0),
      promptTokens,
      ...outputTokens(this.completionTokens, this.chars),
      upstreamModel: this.upstreamModel,
    };
  }
}

/** Quem decide se houve chamada é a presença dela, porque nem todo provedor tem um motivo próprio. */
export function finishWithTools(reason: FinishReason, hasTools: boolean): FinishReason {
  return hasTools && reason === "stop" ? "tool_calls" : reason;
}

/** Id vindo do provedor, ou um novo quando ele não manda nenhum. */
export function toolCallId(id: unknown): string {
  return typeof id === "string" && id.length > 0 ? id : `call_${randomUUID().replaceAll("-", "")}`;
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

/** `message` vai ao cliente e é escrita pelo gateway. O texto do provedor vai em `detail`. */
export function streamError(
  provider: string,
  options: { message?: string; detail?: string; tripCircuit?: boolean; usage?: TokenUsage },
): ProviderError {
  const { message = `O provedor ${provider} interrompeu o stream.`, detail, tripCircuit = true, usage } = options;
  return new ProviderError(message, {
    retryable: true,
    tripCircuit,
    detail,
    statusCode: 502,
    provider,
    errorType: "stream_error",
    usage,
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
    throw streamError(provider, { message: `O provedor ${provider} mandou um evento de stream que nao e JSON.` });
  }
}
