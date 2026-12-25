import { randomUUID } from "node:crypto";
import {
  createNoopMeter,
  DiagConsoleLogger,
  DiagLogLevel,
  diag,
  type MeterProvider,
  ProxyTracerProvider,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";
import type { AppConfig } from "../config.js";
import type { FetchImpl } from "../providers/http.js";
import { SERVICE_VERSION } from "./semconv.js";
import { exportTargets } from "./targets.js";
import { Telemetry } from "./telemetry.js";

export interface TelemetryHandle {
  /** Algum destino ficou ligado. */
  enabled: boolean;
  /** Telemetria para o `buildApp`, presa aos provedores deste handle. Desligada quando nada ligou. */
  telemetry: Telemetry;
  /** Avisos da subida, para o log do gateway. */
  warnings: string[];
  /** Envia o que ainda está em memória e desliga os exportadores. */
  shutdown(): Promise<void>;
}

function disabled(warnings: string[] = []): TelemetryHandle {
  return { enabled: false, telemetry: Telemetry.disabled(), warnings, shutdown: async () => undefined };
}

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
 * Outro SDK registrou um provedor de traces global, como a instrumentação automática carregada por
 * `--import` ou injetada pelo OpenTelemetry Operator. Sem registro, o provedor global não tem delegado.
 */
function externalTracerProvider(): boolean {
  const global = trace.getTracerProvider() as Partial<ProxyTracerProvider>;
  if (typeof global.getDelegateTracer !== "function") return true;
  return global.getDelegateTracer("llm-gateway") !== undefined;
}

function startupError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}

/**
 * Liga o SDK do OpenTelemetry quando há algum destino: collector OTLP de traces, de métricas ou o
 * Langfuse por OTLP. Sem destino, não importa o SDK, não registra nada e não abre conexão: o gateway
 * fica como era.
 *
 * Os provedores são só do gateway e não viram os globais do OpenTelemetry. Assim, um SDK registrado
 * por fora não toma os spans do gateway nem recebe o texto de prompt e resposta, e os destinos
 * configurados aqui continuam recebendo tudo. Cada destino de traces tem o seu processador em lote,
 * e o texto sai dos spans do destino que não pode recebê-lo antes da serialização.
 *
 * Uma falha ao montar o SDK não derruba a subida: a telemetria fica desligada, com um aviso.
 */
export async function startTelemetry(
  config: AppConfig,
  options: { fetchImpl?: FetchImpl } = {},
): Promise<TelemetryHandle> {
  const targets = exportTargets(config);
  if (!targets.enabled) return disabled();

  const warnings: string[] = [];
  if (externalTracerProvider()) {
    warnings.push(
      "Outro SDK do OpenTelemetry ja esta registrado neste processo. O gateway manda os spans e as metricas dele so aos destinos configurados aqui, e o SDK externo nao os recebe.",
    );
  }
  // Falhas de exportação aparecem no stderr. OTEL_LOG_LEVEL=none silencia. O logger de diagnóstico é
  // global, o único global do gateway: ele toma o lugar do de outro SDK no processo, e a API avisa da troca.
  diag.setLogger(new DiagConsoleLogger(), DIAG_LEVELS[config.otelLogLevel] ?? DiagLogLevel.WARN);
  const stops: Array<() => Promise<void>> = [];
  const stopAll = async () => {
    await Promise.allSettled(stops.map((stop) => stop()));
  };

  try {
    const [{ W3CTraceContextPropagator }, { defaultResource, detectResources, envDetector, resourceFromAttributes }] =
      await Promise.all([import("@opentelemetry/core"), import("@opentelemetry/resources")]);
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

    // Sem destino de traces, um provedor que não grava: nunca o global, que pode ser de outro SDK.
    let tracerProvider: TracerProvider = new ProxyTracerProvider();
    if (targets.tracesUrl || targets.langfuse) {
      const [{ BasicTracerProvider, BatchSpanProcessor }, exporters] = await Promise.all([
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
      // Sem register(): o gateway passa o contexto de cada span e lê o traceparent com o próprio propagador.
      const provider = new BasicTracerProvider({ resource, spanProcessors: processors });
      stops.push(() => provider.shutdown());
      tracerProvider = provider;
    }

    let meterProvider: MeterProvider = { getMeter: () => createNoopMeter() };
    if (targets.metricsUrl) {
      const [{ MeterProvider: SdkMeterProvider, PeriodicExportingMetricReader }, { OTLPMetricExporter }] =
        await Promise.all([import("@opentelemetry/sdk-metrics"), import("@opentelemetry/exporter-metrics-otlp-http")]);
      const reader = new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: targets.metricsUrl }),
        exportIntervalMillis: config.otelMetricExportIntervalMs,
        exportTimeoutMillis: Math.min(30_000, config.otelMetricExportIntervalMs),
      });
      const provider = new SdkMeterProvider({ resource, readers: [reader] });
      stops.push(() => provider.shutdown());
      meterProvider = provider;
    }

    const telemetry = new Telemetry({
      tracerProvider,
      meterProvider,
      propagator: new W3CTraceContextPropagator(),
      captureContent: targets.captureContent,
    });
    return {
      enabled: true,
      telemetry,
      warnings,
      shutdown: async () => {
        await stopAll();
        diag.disable();
      },
    };
  } catch (error) {
    await stopAll();
    diag.disable();
    return disabled([
      ...warnings,
      `A observabilidade ficou desligada: o SDK do OpenTelemetry falhou ao ligar (${startupError(error)}).`,
    ]);
  }
}
