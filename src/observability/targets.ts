import { type AppConfig, langfuseReady } from "../config.js";

/** Endpoint OTLP de traces do Langfuse e os cabeçalhos dele. */
export interface LangfuseOtlpTarget {
  url: string;
  headers: Record<string, string>;
}

/** Para onde a telemetria vai e quem pode receber texto de prompt e de resposta. */
export interface ExportTargets {
  /** Algum destino configurado. Sem nenhum, a telemetria inteira fica desligada (no-op). */
  enabled: boolean;
  tracesUrl: string;
  metricsUrl: string;
  langfuse?: LangfuseOtlpTarget;
  /** O collector recebe o texto: OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY ou SPAN_AND_EVENT. */
  collectorContent: boolean;
  /** O Langfuse recebe o texto: LANGFUSE_SEND_CONTENT=true. */
  langfuseContent: boolean;
  /** Os spans guardam o texto (já redigido), porque algum destino pode recebê-lo. */
  captureContent: boolean;
}

/**
 * O Langfuse recebe traces OTLP/HTTP em /api/public/otel/v1/traces (Cloud e self-hosted a partir da
 * v3.22). Com LANGFUSE_PROJECT_ID, usa a autenticação da documentação atual: Bearer com a chave
 * secreta e o id do projeto no cabeçalho langfuse-project-id. Sem ele, Basic com as duas chaves, o
 * formato da API de ingestão, que a documentação não cita para o OTLP (a subida avisa). O cabeçalho
 * x-langfuse-ingestion-version: 4 evita a espera de até 10 minutos para os dados aparecerem.
 */
export function langfuseOtlpTarget(config: AppConfig): LangfuseOtlpTarget {
  const headers: Record<string, string> = { "x-langfuse-ingestion-version": "4" };
  if (config.langfuseProjectId) {
    headers.authorization = `Bearer ${config.langfuseSecretKey}`;
    headers["langfuse-project-id"] = config.langfuseProjectId;
  } else {
    const token = Buffer.from(`${config.langfusePublicKey}:${config.langfuseSecretKey}`).toString("base64");
    headers.authorization = `Basic ${token}`;
  }
  return { url: `${config.langfuseBaseUrl.replace(/\/+$/, "")}/api/public/otel/v1/traces`, headers };
}

export function exportTargets(config: AppConfig): ExportTargets {
  const langfuseOn = config.langfuseExport === "otlp" && langfuseReady(config);
  // OTEL_SDK_DISABLED desliga o SDK inteiro, e o envio OTLP ao Langfuse passa por ele.
  const langfuse = langfuseOn && !config.otelSdkDisabled ? langfuseOtlpTarget(config) : undefined;
  const spanContent = config.otelCaptureContent === "SPAN_ONLY" || config.otelCaptureContent === "SPAN_AND_EVENT";
  const collectorContent = Boolean(config.otelTracesEndpoint) && spanContent;
  const langfuseContent = langfuse !== undefined && config.langfuseSendContent;
  return {
    enabled: Boolean(config.otelTracesEndpoint || config.otelMetricsEndpoint || langfuse),
    tracesUrl: config.otelTracesEndpoint,
    metricsUrl: config.otelMetricsEndpoint,
    langfuse,
    collectorContent,
    langfuseContent,
    captureContent: collectorContent || langfuseContent,
  };
}
