import { setTimeout as sleep } from "node:timers/promises";
import { type Attributes, SpanKind } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-node";
import type { FetchImpl } from "../providers/http.js";
import { CONTENT_ATTRIBUTES } from "./semconv.js";

/*
 * Exportadores usados só com a telemetria ligada. `otel.ts` importa este módulo dinamicamente, para o
 * gateway sem observabilidade não carregar o SDK.
 */

export type SpanTransform = (span: ReadableSpan) => ReadableSpan;

/** Cópia do span com outros atributos. O span original segue intacto para os outros destinos. */
export function withAttributes(span: ReadableSpan, attributes: Attributes): ReadableSpan {
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status,
    attributes,
    links: span.links,
    events: span.events,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

function withoutContent(attributes: Attributes): Attributes {
  const copy = { ...attributes };
  for (const key of CONTENT_ATTRIBUTES) delete copy[key];
  return copy;
}

/** Tira prompt e resposta do span, para o destino que não pode recebê-los. */
export function stripContent(span: ReadableSpan): ReadableSpan {
  if (!CONTENT_ATTRIBUTES.some((key) => key in span.attributes)) return span;
  return withAttributes(span, withoutContent(span.attributes));
}

/** Atributos de uso que o Langfuse somaria de novo se ficassem também no span do pedido. */
const REQUEST_USAGE = ["gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens"];

/**
 * Atributos que o Langfuse lê do OTLP. O span do pedido vira o observation raiz, do tipo span, com o
 * mesmo nome de trace da API de ingestão (chat.completion). Cada tentativa vira uma generation com o
 * custo calculado pelo gateway. O pulo do disjuntor não chamou modelo, então fica como span. O uso por
 * pedido sai do span raiz porque o Langfuse soma o das generations.
 */
export function langfuseTransform(allowContent: boolean): SpanTransform {
  return (span) => {
    const attributes = allowContent ? { ...span.attributes } : withoutContent(span.attributes);
    if (span.kind === SpanKind.SERVER) {
      for (const key of REQUEST_USAGE) delete attributes[key];
      attributes["langfuse.observation.type"] = "span";
      attributes["langfuse.trace.name"] = "chat.completion";
      attributes["langfuse.trace.tags"] = ["llm-gateway"];
    } else if (
      attributes["gen_ai.operation.name"] !== undefined &&
      attributes["gateway.attempt.outcome"] !== "skipped_circuit_open"
    ) {
      attributes["langfuse.observation.type"] = "generation";
      const cost = attributes["gateway.cost_usd"];
      if (typeof cost === "number") attributes["langfuse.observation.cost_details"] = JSON.stringify({ total: cost });
    } else {
      attributes["langfuse.observation.type"] = "span";
    }
    return withAttributes(span, attributes);
  };
}

/** Aplica uma transformação a cada span antes de entregá-lo ao exportador de verdade. */
export class TransformingSpanExporter implements SpanExporter {
  constructor(
    private readonly inner: SpanExporter,
    private readonly transform: SpanTransform,
  ) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export(spans.map(this.transform), resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  async forceFlush(): Promise<void> {
    await this.inner.forceFlush?.();
  }
}

export interface FetchOtlpOptions {
  url: string;
  headers: Record<string, string>;
  fetchImpl: FetchImpl;
  /** Prazo do envio de um lote, com as novas tentativas. Padrão: 10 segundos. */
  timeoutMs?: number;
  /** Novas tentativas quando o destino responde 429, 502, 503 ou 504. Padrão: 2. */
  retries?: number;
  /** Espera antes da primeira nova tentativa sem `Retry-After`, dobrada a cada uma. Padrão: 1 segundo. */
  retryDelayMs?: number;
}

/** Os status em que o exportador OTLP padrão também tenta de novo: limite de taxa e destino fora do ar. */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/** Espera pedida por `Retry-After`, em segundos ou como data HTTP. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * OTLP/HTTP com JSON por fetch. O exportador padrão do OpenTelemetry soma aos cabeçalhos os de
 * OTEL_EXPORTER_OTLP_HEADERS, que costumam levar a credencial do collector. Este manda só os
 * cabeçalhos dados, então a credencial de um destino não vaza para o outro.
 *
 * Como o padrão, tenta de novo em 429, 502, 503 e 504, respeitando `Retry-After`, sem passar do prazo
 * do lote: um limite de taxa do Langfuse não perde o lote na primeira resposta.
 */
export class FetchOtlpSpanExporter implements SpanExporter {
  private readonly pending = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly options: FetchOtlpOptions) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    if (this.stopped) {
      resultCallback({ code: ExportResultCode.FAILED, error: new Error("Exportador OTLP ja desligado.") });
      return;
    }
    const task = this.send(spans).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (error: unknown) =>
        resultCallback({
          code: ExportResultCode.FAILED,
          error: error instanceof Error ? error : new Error(String(error)),
        }),
    );
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  private async send(spans: ReadableSpan[]): Promise<void> {
    const payload = JsonTraceSerializer.serializeRequest(spans);
    if (!payload) throw new Error("Nao foi possivel serializar os spans em OTLP.");
    const body = new TextDecoder().decode(payload);
    const timeoutMs = this.options.timeoutMs ?? 10_000;
    const deadline = Date.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    let delay = this.options.retryDelayMs ?? 1_000;
    for (let retry = 0; ; retry++) {
      const response = await this.options.fetchImpl(this.options.url, {
        method: "POST",
        headers: { ...this.options.headers, "content-type": "application/json" },
        body,
        signal,
      });
      // Lê o corpo para liberar a conexão, mesmo quando não interessa.
      await response.arrayBuffer().catch(() => undefined);
      if (response.ok) return;
      const error = new Error(`O destino OTLP ${this.options.url} respondeu HTTP ${response.status}.`);
      if (!RETRYABLE_STATUS.has(response.status) || retry >= (this.options.retries ?? 2)) throw error;
      const wait = retryAfterMs(response.headers.get("retry-after")) ?? delay;
      // Uma espera que passa do prazo do lote não adianta: o envio seria cortado no meio.
      if (Date.now() + wait >= deadline) throw error;
      await sleep(wait, undefined, { signal });
      delay *= 2;
    }
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.pending);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await this.forceFlush();
  }
}
