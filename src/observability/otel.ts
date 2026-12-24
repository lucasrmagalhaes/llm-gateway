import { randomUUID } from "node:crypto";
import { context, DiagConsoleLogger, DiagLogLevel, diag, metrics, propagation, trace } from "@opentelemetry/api";
import type { AppConfig } from "../config.js";
import type { FetchImpl } from "../providers/http.js";
import { SERVICE_VERSION } from "./semconv.js";
import { exportTargets } from "./targets.js";

export interface TelemetryHandle {
  /** O SDK foi ligado e registrado como provedor global do OpenTelemetry. */
  enabled: boolean;
  /** Envia o que ainda está em memória e desliga os exportadores. */
  shutdown(): Promise<void>;
}

const DISABLED: TelemetryHandle = { enabled: false, shutdown: async () => undefined };

const DIAG_LEVELS: Record<string, DiagLogLevel> = {
  none: DiagLogLevel.NONE,
  error: DiagLogLevel.ERROR,
  warn: DiagLogLevel.WARN,
  info: DiagLogLevel.INFO,
  debug: DiagLogLevel.DEBUG,
  verbose: DiagLogLevel.VERBOSE,
  all: DiagLogLevel.ALL,
};

/**
 * Liga o SDK do OpenTelemetry quando há algum destino: collector OTLP de traces, de métricas ou o
 * Langfuse por OTLP. Sem destino, não importa o SDK, não registra nada e não abre conexão: o gateway
 * fica como era.
 *
 * Cada destino de traces tem o seu processador em lote, e o texto de prompt e resposta sai dos spans
 * do destino que não pode recebê-lo antes da serialização.
 */
export async function startTelemetry(
  config: AppConfig,
  options: { fetchImpl?: FetchImpl } = {},
): Promise<TelemetryHandle> {
  const targets = exportTargets(config);
  if (!targets.enabled) return DISABLED;

  // Falhas de exportação aparecem no stderr. OTEL_LOG_LEVEL=none silencia.
  diag.setLogger(new DiagConsoleLogger(), DIAG_LEVELS[config.otelLogLevel] ?? DiagLogLevel.WARN);
  const { defaultResource, detectResources, envDetector, resourceFromAttributes } = await import(
    "@opentelemetry/resources"
  );
  // OTEL_RESOURCE_ATTRIBUTES e OTEL_SERVICE_NAME, lidos pelo envDetector, têm a palavra final.
  const resource = defaultResource()
    .merge(
      resourceFromAttributes({
        "service.name": config.otelServiceName,
        "service.version": SERVICE_VERSION,
        "service.instance.id": randomUUID(),
        "deployment.environment.name": config.nodeEnv.toLowerCase(),
      }),
    )
    .merge(detectResources({ detectors: [envDetector] }));
  const stops: Array<() => Promise<void>> = [];

  if (targets.tracesUrl || targets.langfuse) {
    const [{ BatchSpanProcessor, NodeTracerProvider }, exporters] = await Promise.all([
      import("@opentelemetry/sdk-trace-node"),
      import("./exporters.js"),
    ]);
    const processors = [];
    if (targets.tracesUrl) {
      const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
      const collector = new OTLPTraceExporter({ url: targets.tracesUrl });
      processors.push(
        new BatchSpanProcessor(
          targets.collectorContent
            ? collector
            : new exporters.TransformingSpanExporter(collector, exporters.stripContent),
        ),
      );
    }
    if (targets.langfuse) {
      const langfuse = new exporters.FetchOtlpSpanExporter({
        ...targets.langfuse,
        fetchImpl: options.fetchImpl ?? fetch,
      });
      processors.push(
        new BatchSpanProcessor(
          new exporters.TransformingSpanExporter(langfuse, exporters.langfuseTransform(targets.langfuseContent)),
        ),
      );
    }
    const provider = new NodeTracerProvider({ resource, spanProcessors: processors });
    // Registra o provedor e o propagador W3C (traceparent) globais.
    provider.register();
    stops.push(() => provider.shutdown());
  }

  if (targets.metricsUrl) {
    const [{ MeterProvider, PeriodicExportingMetricReader }, { OTLPMetricExporter }] = await Promise.all([
      import("@opentelemetry/sdk-metrics"),
      import("@opentelemetry/exporter-metrics-otlp-http"),
    ]);
    const reader = new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: targets.metricsUrl }),
      exportIntervalMillis: config.otelMetricExportIntervalMs,
      exportTimeoutMillis: Math.min(30_000, config.otelMetricExportIntervalMs),
    });
    const meterProvider = new MeterProvider({ resource, readers: [reader] });
    metrics.setGlobalMeterProvider(meterProvider);
    stops.push(() => meterProvider.shutdown());
  }

  return {
    enabled: true,
    shutdown: async () => {
      await Promise.allSettled(stops.map((stop) => stop()));
      trace.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
      diag.disable();
    },
  };
}
