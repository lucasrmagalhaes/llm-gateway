import { type Span, SpanStatusCode, trace } from "@opentelemetry/api";

export const tracer = trace.getTracer("llm-gateway", "0.1.0");

export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, async (span) => {
    try {
      for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, value);
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.recordException(error instanceof Error ? error : new Error(String(error)));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : "erro",
      });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Span aberto à mão, para operações que continuam depois que a função retorna, como um stream. */
export function startSpan(name: string, attributes: Record<string, string | number | boolean>): Span {
  const span = tracer.startSpan(name);
  for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, value);
  return span;
}

export function endSpan(span: Span, error?: unknown): void {
  if (error === undefined) {
    span.setStatus({ code: SpanStatusCode.OK });
  } else {
    span.recordException(error instanceof Error ? error : new Error(String(error)));
    span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : "erro" });
  }
  span.end();
}

export async function startTracing(serviceName: string, endpoint: string): Promise<{ shutdown: () => Promise<void> }> {
  if (!endpoint) return { shutdown: async () => undefined };
  const [{ NodeTracerProvider, BatchSpanProcessor }, { OTLPTraceExporter }, { resourceFromAttributes }] =
    await Promise.all([
      import("@opentelemetry/sdk-trace-node"),
      import("@opentelemetry/exporter-trace-otlp-http"),
      import("@opentelemetry/resources"),
    ]);
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ url: endpoint }))],
  });
  provider.register();
  return {
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}
