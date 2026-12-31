import {
  type Attributes,
  type Context,
  type Counter,
  defaultTextMapGetter,
  type Histogram,
  type Meter,
  type MeterProvider,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  type TextMapGetter,
  type Tracer,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";
import type { CacheHit } from "../cache/cache.js";
import { GatewayError, ProviderError } from "../errors.js";
import type { CircuitState } from "../routing/circuit-breaker.js";
import type { AttemptObserver, AttemptTracker, SkippedOutcome } from "../routing/router.js";
import type {
  Attempt,
  CacheKind,
  CatalogModel,
  ChatMessage,
  CompletionResult,
  Provider,
  ProviderCall,
  StreamEvent,
} from "../types.js";
import { costNano, nanoToUsd } from "../util/money.js";
import {
  attemptErrorType,
  CHAT_OPERATION,
  CHAT_ROUTE,
  CIRCUIT_VALUES,
  errorSummary,
  exceptionName,
  GENAI_DURATION_BUCKETS,
  GENAI_SCHEMA_URL,
  GENAI_TOKEN_BUCKETS,
  genAiProviderName,
  HTTP_DURATION_BUCKETS,
  inputMessagesJson,
  METRICS,
  outputMessagesJson,
  SERVICE_VERSION,
} from "./semconv.js";

/** Lê o contexto de trace dos cabeçalhos, como o W3CTraceContextPropagator que `startTelemetry` monta. */
export interface ContextExtractor {
  extract(context: Context, carrier: unknown, getter: TextMapGetter): Context;
}

export interface TelemetryOptions {
  tracerProvider: TracerProvider;
  meterProvider: MeterProvider;
  propagator: ContextExtractor;
  /** Grava prompt e resposta, já redigidos, nos spans. Os exportadores tiram o texto de quem não pode recebê-lo. */
  captureContent: boolean;
}

/** O que o span do servidor precisa saber do pedido HTTP. */
export interface HttpRequestInfo {
  method: string;
  path: string;
  scheme: string;
  host: string;
  port?: number;
  userAgent?: string;
  protocolVersion?: string;
  requestId: string;
  headers: Record<string, string | string[] | undefined>;
}

/** Resumo de um pedido atendido, venha do cache ou de um provedor. */
export interface RequestOutcome {
  result: CompletionResult;
  servedModel: string;
  cache: CacheKind;
  score?: number;
  costNano: number;
  savedNano: number;
  fellback: boolean;
  attempts: Attempt[];
  redactions: number;
  ttftMs?: number;
}

/** Stream interrompido depois do primeiro pedaço, quando a resposta já era 200. */
export interface InterruptedStream {
  provider: string;
  servedModel: string;
  /** `coalesced` para quem pegou carona na chamada de outro pedido. */
  cache: CacheKind;
  fellback: boolean;
  attempts: Attempt[];
  /** Estimativa do custo do que o provedor já tinha gerado. */
  costNano: number;
  ttftMs: number;
  redactions: number;
  /** Quem parou: o cliente, que fechou a conexão, ou o provedor, que falhou no meio. */
  reason: "client_closed" | "upstream_stream_error";
}

/**
 * Telemetria de um pedido de chat. O span do servidor nasce no começo do pedido e termina uma vez só,
 * no primeiro destes: `succeed`, `interrupt`, `fail`, `abort` ou `finish`.
 */
export interface RequestTrace {
  /** Pedido autenticado e validado. */
  describe(info: { model: string; stream: boolean; userId: string }): void;
  /** Resultado da consulta ao cache, que começou em `startedAt`. Um acerto vira um span filho. */
  cacheResult(messages: ChatMessage[], hit: CacheHit | null, startedAt: number): void;
  /** Observador do roteador: um span filho por tentativa. `outputFilter` aplica os guardrails ao texto gravado. */
  attempts(outputFilter: (text: string) => string): AttemptObserver | undefined;
  succeed(outcome: RequestOutcome): void;
  interrupt(stream: InterruptedStream, cause: unknown): void;
  /** Erro lançado pela rota, antes da resposta. */
  fail(error: unknown): void;
  /**
   * O cliente fechou a conexão antes de mandar o corpo inteiro. O Fastify não roda a rota nem o hook
   * de resposta, então só este fecha o span.
   */
  abort(): void;
  /** Fim da resposta HTTP. Fecha o span que nenhum dos outros fechou, como num corpo JSON inválido. */
  finish(statusCode: number): void;
}

/** Telemetria desligada: nada é criado nem medido. */
export const NOOP_TRACE: RequestTrace = {
  describe: () => undefined,
  cacheResult: () => undefined,
  attempts: () => undefined,
  succeed: () => undefined,
  interrupt: () => undefined,
  fail: () => undefined,
  abort: () => undefined,
  finish: () => undefined,
};

/**
 * Telemetria não muda o pedido. Um erro dentro dela (um bug, um SDK com defeito) vai para `onError` e
 * o pedido segue como se ela não existisse: sem esta proteção, ele viraria um 500 ou, no meio de um
 * stream, um quadro de erro para o cliente.
 */
function guardTrace(trace: RequestTrace, onError: (error: unknown) => void): RequestTrace {
  const safely = <T>(work: () => T): T | undefined => {
    try {
      return work();
    } catch (error) {
      onError(error);
      return undefined;
    }
  };
  return {
    describe: (info) => {
      safely(() => trace.describe(info));
    },
    cacheResult: (messages, hit, startedAt) => {
      safely(() => trace.cacheResult(messages, hit, startedAt));
    },
    attempts: (outputFilter) => safely(() => trace.attempts(outputFilter)),
    succeed: (outcome) => {
      safely(() => trace.succeed(outcome));
    },
    interrupt: (stream, cause) => {
      safely(() => trace.interrupt(stream, cause));
    },
    fail: (error) => {
      safely(() => trace.fail(error));
    },
    abort: () => {
      safely(() => trace.abort());
    },
    finish: (statusCode) => {
      safely(() => trace.finish(statusCode));
    },
  };
}

/**
 * `gateway.error.code` e `error.type` do cliente que fecha a conexão, em qualquer momento do pedido.
 * Não é falha do gateway nem do provedor: nenhum span fica com status de erro por isso.
 */
const CLIENT_CLOSED = "client_closed";

/** Valor vindo do cliente que vira atributo. O limite evita span gigante com um campo enorme. */
function clip(value: string, max = 256): string {
  return value.length > max ? value.slice(0, max) : value;
}

function attemptLabels(attempts: Attempt[]): string[] {
  return attempts.map((attempt) => `${attempt.modelId}:${attempt.outcome}`);
}

class Instruments {
  readonly inferenceDuration: Histogram;
  readonly inputTokens: Histogram;
  readonly outputTokens: Histogram;
  readonly usageInputTokens: Counter;
  readonly usageOutputTokens: Counter;
  readonly timeToFirstChunk: Histogram;
  readonly timePerOutputChunk: Histogram;
  readonly httpServerDuration: Histogram;
  readonly cost: Counter;
  readonly costSaved: Counter;
  readonly cacheLookups: Counter;
  readonly fallbacks: Counter;
  readonly attempts: Counter;

  constructor(readonly meter: Meter) {
    const seconds = { unit: "s", advice: { explicitBucketBoundaries: GENAI_DURATION_BUCKETS } };
    const tokens = { unit: "{token}", advice: { explicitBucketBoundaries: GENAI_TOKEN_BUCKETS } };
    this.inferenceDuration = meter.createHistogram(METRICS.inferenceDuration, {
      ...seconds,
      description: "Duracao de cada chamada de inferencia, incluindo as respondidas pelo cache",
    });
    this.inputTokens = meter.createHistogram(METRICS.inputTokens, {
      ...tokens,
      description: "Tokens de entrada por chamada de inferencia",
    });
    this.outputTokens = meter.createHistogram(METRICS.outputTokens, {
      ...tokens,
      description: "Tokens de saida por chamada de inferencia",
    });
    this.usageInputTokens = meter.createCounter(METRICS.usageInputTokens, {
      unit: "{token}",
      description: "Tokens de entrada informados pelos provedores",
    });
    this.usageOutputTokens = meter.createCounter(METRICS.usageOutputTokens, {
      unit: "{token}",
      description: "Tokens de saida informados pelos provedores",
    });
    this.timeToFirstChunk = meter.createHistogram(METRICS.timeToFirstChunk, {
      ...seconds,
      description: "Tempo ate o primeiro pedaco de uma resposta em streaming",
    });
    this.timePerOutputChunk = meter.createHistogram(METRICS.timePerOutputChunk, {
      ...seconds,
      description: "Intervalo entre pedacos de uma resposta em streaming, depois do primeiro",
    });
    this.httpServerDuration = meter.createHistogram(METRICS.httpServerDuration, {
      unit: "s",
      advice: { explicitBucketBoundaries: HTTP_DURATION_BUCKETS },
      description: "Duracao dos pedidos HTTP de chat completions",
    });
    this.cost = meter.createCounter(METRICS.cost, { unit: "{USD}", description: "Custo dos pedidos, em dolares" });
    this.costSaved = meter.createCounter(METRICS.costSaved, {
      unit: "{USD}",
      description: "Custo evitado por respostas do cache, em dolares",
    });
    this.cacheLookups = meter.createCounter(METRICS.cacheLookups, {
      unit: "{lookup}",
      description: "Consultas ao cache por resultado",
    });
    this.fallbacks = meter.createCounter(METRICS.fallbacks, {
      unit: "{request}",
      description: "Pedidos atendidos por um modelo diferente do pedido",
    });
    this.attempts = meter.createCounter(METRICS.attempts, {
      unit: "{attempt}",
      description: "Tentativas de chamada a provedores por resultado",
    });
  }
}

/** O que os spans e métricas de um pedido compartilham. */
interface Core {
  tracer: Tracer;
  instruments: Instruments;
  propagator: ContextExtractor;
  captureContent: boolean;
}

export class Telemetry {
  private readonly core?: Core;

  /** Sem opções, a telemetria fica desligada. */
  constructor(options?: TelemetryOptions) {
    if (!options) return;
    this.core = {
      tracer: options.tracerProvider.getTracer("llm-gateway", SERVICE_VERSION, { schemaUrl: GENAI_SCHEMA_URL }),
      instruments: new Instruments(
        options.meterProvider.getMeter("llm-gateway", SERVICE_VERSION, { schemaUrl: GENAI_SCHEMA_URL }),
      ),
      propagator: options.propagator,
      captureContent: options.captureContent,
    };
  }

  /** Telemetria desligada: não custa nada por pedido. É o padrão do `buildApp`. */
  static disabled(): Telemetry {
    return new Telemetry();
  }

  get enabled(): boolean {
    return this.core !== undefined;
  }

  /** Telemetria de um pedido. Um erro dentro dela vai para `onError`, e o pedido segue sem ela. */
  startRequest(info: HttpRequestInfo, onError: (error: unknown) => void): RequestTrace {
    if (!this.core) return NOOP_TRACE;
    try {
      return guardTrace(new RecordingTrace(this.core, info), onError);
    } catch (error) {
      onError(error);
      return NOOP_TRACE;
    }
  }

  /** Estado dos disjuntores como gauge, lido a cada exportação de métricas. */
  observeCircuits(read: () => Record<string, CircuitState>, onError: (error: unknown) => void): void {
    if (!this.core) return;
    try {
      const gauge = this.core.instruments.meter.createObservableGauge(METRICS.circuitState, {
        unit: "{state}",
        description: "Estado do disjuntor por provedor: 0 fechado, 1 meio aberto, 2 aberto",
      });
      gauge.addCallback((result) => {
        for (const [provider, state] of Object.entries(read())) {
          result.observe(CIRCUIT_VALUES[state], { "gen_ai.provider.name": genAiProviderName(provider) });
        }
      });
    } catch (error) {
      onError(error);
    }
  }
}

/** Pedido que não terminou bem. */
interface ErrorInfo {
  /** `error.type`, no span e em `http.server.request.duration`. */
  type: string;
  /**
   * Falha do gateway ou do provedor: marca o span como erro e registra a exceção, as duas com a
   * descrição de `errorSummary`. O cliente que desistiu não tem, e o span fica sem status de erro.
   */
  failure?: { cause?: unknown };
}

class RecordingTrace implements RequestTrace {
  private readonly span: Span;
  private readonly context: Context;
  private readonly startedAt = performance.now();
  private model = "";
  private userId = "";
  private ended = false;

  constructor(
    private readonly core: Core,
    private readonly info: HttpRequestInfo,
  ) {
    // Contexto W3C (traceparent) de quem chamou: o span do gateway vira filho do span do cliente.
    const parent = core.propagator.extract(ROOT_CONTEXT, info.headers, defaultTextMapGetter);
    const attributes: Attributes = {
      "http.request.method": info.method,
      "http.route": CHAT_ROUTE,
      "url.path": info.path,
      "url.scheme": info.scheme,
      "server.address": info.host,
      "gateway.request.id": clip(info.requestId),
    };
    if (info.port !== undefined) attributes["server.port"] = info.port;
    if (info.userAgent) attributes["user_agent.original"] = clip(info.userAgent, 512);
    if (info.protocolVersion) attributes["network.protocol.version"] = info.protocolVersion;
    this.span = core.tracer.startSpan(`${info.method} ${CHAT_ROUTE}`, { kind: SpanKind.SERVER, attributes }, parent);
    this.context = trace.setSpan(parent, this.span);
  }

  describe(info: { model: string; stream: boolean; userId: string }): void {
    this.model = clip(info.model);
    this.userId = info.userId;
    this.span.setAttributes({
      "gen_ai.operation.name": CHAT_OPERATION,
      "gen_ai.request.model": this.model,
      "user.id": info.userId,
    });
    if (info.stream) this.span.setAttributes({ "gateway.stream": true, "gen_ai.request.stream": true });
  }

  cacheResult(messages: ChatMessage[], hit: CacheHit | null, startedAt: number): void {
    this.core.instruments.cacheLookups.add(1, { "gateway.cache": hit?.kind ?? "miss" });
    if (hit) this.recordCacheHit(hit, messages, startedAt);
  }

  private recordCacheHit(hit: CacheHit, messages: ChatMessage[], started: number): void {
    const { stored } = hit;
    // Nas tentativas, gen_ai.request.model é o modelo pedido ao provedor. O acerto de cache não chama
    // nenhum, então a métrica fica sem ele, e o span leva o id pedido ao gateway. A convenção GenAI
    // v0.1.0 não tem atributo para resposta vinda de cache: o tipo de acerto vai em gateway.cache, que
    // separa nas métricas da convenção a resposta do cache das chamadas a provedores.
    const metricAttributes: Attributes = {
      "gen_ai.operation.name": CHAT_OPERATION,
      "gen_ai.provider.name": genAiProviderName(stored.provider),
      "gen_ai.response.model": stored.upstreamModel,
      "gateway.cache": hit.kind,
    };
    const attributes: Attributes = {
      ...metricAttributes,
      "gen_ai.request.model": this.model,
      "gen_ai.response.finish_reasons": [stored.finishReason],
      "gateway.model.id": stored.modelId,
    };
    if (hit.score !== undefined) attributes["gateway.semantic_score"] = hit.score;
    if (this.userId) attributes["user.id"] = this.userId;
    if (this.core.captureContent) {
      // O texto guardado no cache já passou pelos guardrails de saída.
      attributes["gen_ai.input.messages"] = inputMessagesJson(messages);
      attributes["gen_ai.output.messages"] = outputMessagesJson(stored.content);
    }
    // Resposta inteira do cache: nenhum token gasto, então nenhum gen_ai.usage.*.
    this.core.tracer
      .startSpan(
        `${CHAT_OPERATION} ${this.model}`,
        { kind: SpanKind.INTERNAL, startTime: started, attributes },
        this.context,
      )
      .end();
    const { instruments } = this.core;
    instruments.inferenceDuration.record((performance.now() - started) / 1000, metricAttributes);
    instruments.inputTokens.record(0, metricAttributes);
    instruments.outputTokens.record(0, metricAttributes);
  }

  attempts(outputFilter: (text: string) => string): AttemptObserver {
    return {
      skipped: (model, outcome) => this.skipped(model, outcome),
      start: (attempt) => new AttemptSpan(this.core, this.context, this.userId, attempt, outputFilter),
    };
  }

  private skipped(model: CatalogModel, outcome: SkippedOutcome): void {
    const provider = genAiProviderName(model.provider);
    this.core.instruments.attempts.add(1, {
      "gen_ai.provider.name": provider,
      "gateway.model.id": model.id,
      "gateway.attempt.outcome": outcome,
    });
    // Provedor sem chave é configuração, e modelo que não aceita um parâmetro é característica dele.
    // Nenhum dos dois é falha do pedido: só entram na métrica.
    if (outcome !== "skipped_circuit_open") return;
    const attributes: Attributes = {
      "gen_ai.operation.name": CHAT_OPERATION,
      "gen_ai.provider.name": provider,
      "gen_ai.request.model": model.upstreamModel,
      "gateway.model.id": model.id,
      "gateway.attempt.outcome": outcome,
      "error.type": "circuit_open",
    };
    if (this.userId) attributes["user.id"] = this.userId;
    const span = this.core.tracer.startSpan(
      `${CHAT_OPERATION} ${model.upstreamModel}`,
      { kind: SpanKind.INTERNAL, attributes },
      this.context,
    );
    span.setStatus({ code: SpanStatusCode.ERROR, message: "Circuito aberto: o provedor foi pulado sem chamada." });
    span.end();
  }

  succeed(outcome: RequestOutcome): void {
    const provider = outcome.result.provider;
    // gen_ai.system e gen_ai.response.model com o id do catálogo vêm do span antigo (chat.completion)
    // e continuam aqui por compatibilidade. O nome atual do provedor é gen_ai.provider.name.
    const attributes: Attributes = {
      "gateway.cache": outcome.cache,
      "gateway.fallback": outcome.fellback,
      "gateway.cost_usd": nanoToUsd(outcome.costNano),
      "gateway.cost_saved_usd": nanoToUsd(outcome.savedNano),
      "gateway.redactions": outcome.redactions,
      "gen_ai.system": provider,
      "gen_ai.provider.name": genAiProviderName(provider),
      "gen_ai.response.model": outcome.servedModel,
      "gen_ai.response.finish_reasons": [outcome.result.finishReason],
      "gen_ai.usage.input_tokens": outcome.result.promptTokens,
      "gen_ai.usage.output_tokens": outcome.result.completionTokens,
    };
    if (outcome.attempts.length > 0) attributes["gateway.attempts"] = attemptLabels(outcome.attempts);
    if (outcome.score !== undefined) attributes["gateway.semantic_score"] = outcome.score;
    if (outcome.ttftMs !== undefined) {
      attributes["gateway.stream.ttft_ms"] = outcome.ttftMs;
      attributes["gen_ai.response.time_to_first_chunk"] = outcome.ttftMs / 1000;
    }
    this.recordRequest(provider, outcome.servedModel, outcome);
    this.close(200, attributes);
  }

  interrupt(stream: InterruptedStream, cause: unknown): void {
    const attributes: Attributes = {
      "gateway.cache": stream.cache,
      "gateway.fallback": stream.fellback,
      "gateway.cost_usd": nanoToUsd(stream.costNano),
      "gateway.redactions": stream.redactions,
      "gateway.stream.ttft_ms": stream.ttftMs,
      "gen_ai.response.time_to_first_chunk": stream.ttftMs / 1000,
      "gen_ai.system": stream.provider,
      "gen_ai.provider.name": genAiProviderName(stream.provider),
      "gen_ai.response.model": stream.servedModel,
      // O stream parou antes do evento final: a convenção pede `error` no lugar do motivo que não veio.
      "gen_ai.response.finish_reasons": ["error"],
    };
    if (stream.attempts.length > 0) attributes["gateway.attempts"] = attemptLabels(stream.attempts);
    this.recordRequest(stream.provider, stream.servedModel, {
      costNano: stream.costNano,
      savedNano: 0,
      cache: stream.cache,
      fellback: stream.fellback,
    });
    // A resposta já era 200: o status HTTP fica, e o motivo vai em error.type e gateway.error.code.
    attributes["gateway.error.code"] = stream.reason;
    const failure = stream.reason === CLIENT_CLOSED ? undefined : { cause };
    this.close(200, attributes, { type: stream.reason, failure });
  }

  fail(error: unknown): void {
    if (!(error instanceof GatewayError)) {
      this.close(500, {}, { type: attemptErrorType(error), failure: { cause: error } });
      return;
    }
    const attributes: Attributes = { "gateway.error.code": error.code };
    if (error.attempts && error.attempts.length > 0) attributes["gateway.attempts"] = attemptLabels(error.attempts);
    // Na convenção HTTP, 4xx é erro do cliente e não marca o span do servidor como erro. O cliente
    // que desistiu antes do primeiro pedaço (499) leva error.type, como nos outros momentos.
    let info: ErrorInfo | undefined;
    if (error.code === CLIENT_CLOSED) info = { type: CLIENT_CLOSED };
    else if (error.statusCode >= 500) {
      info = { type: String(error.statusCode), failure: { cause: error } };
    }
    this.close(error.statusCode, attributes, info);
  }

  abort(): void {
    // 499 é o código do nginx para o cliente que fecha a conexão antes da resposta, o mesmo que o
    // gateway usa quando o cliente desiste antes do primeiro pedaço. Ele não chega ao cliente.
    this.close(499, { "gateway.error.code": CLIENT_CLOSED }, { type: CLIENT_CLOSED });
  }

  finish(statusCode: number): void {
    this.close(statusCode, {}, statusCode >= 500 ? { type: String(statusCode), failure: {} } : undefined);
  }

  private recordRequest(
    provider: string,
    servedModel: string,
    money: { costNano: number; savedNano: number; cache: CacheKind; fellback: boolean },
  ): void {
    const { instruments } = this.core;
    if (money.costNano > 0) {
      instruments.cost.add(nanoToUsd(money.costNano), {
        "gen_ai.provider.name": genAiProviderName(provider),
        "gateway.model.id": servedModel,
      });
    }
    if (money.savedNano > 0) {
      instruments.costSaved.add(nanoToUsd(money.savedNano), {
        "gateway.cache": money.cache,
        "gateway.model.id": servedModel,
      });
    }
    if (money.fellback) {
      instruments.fallbacks.add(1, { "gen_ai.request.model": this.model, "gateway.model.id": servedModel });
    }
  }

  private close(statusCode: number, attributes: Attributes, error?: ErrorInfo): void {
    if (this.ended) return;
    this.ended = true;
    const span = this.span;
    span.setAttributes(attributes);
    span.setAttribute("http.response.status_code", statusCode);
    const failure = error?.failure;
    if (error) span.setAttribute("error.type", error.type);
    if (failure?.cause === undefined) {
      // O motivo de um 5xx sem exceção, como o do corpo JSON inválido, está no próprio código HTTP.
      if (failure) span.setStatus({ code: SpanStatusCode.ERROR });
    } else {
      // Nem a mensagem original nem o stack: podem trazer texto do provedor ou do pedido.
      const description = errorSummary(failure.cause);
      span.setStatus({ code: SpanStatusCode.ERROR, message: description });
      span.recordException({ name: exceptionName(failure.cause), message: description });
    }
    span.end();
    const metricAttributes: Attributes = {
      "http.request.method": this.info.method,
      "http.route": CHAT_ROUTE,
      "http.response.status_code": statusCode,
      "url.scheme": this.info.scheme,
    };
    if (this.info.protocolVersion) metricAttributes["network.protocol.version"] = this.info.protocolVersion;
    if (error) metricAttributes["error.type"] = error.type;
    this.core.instruments.httpServerDuration.record((performance.now() - this.startedAt) / 1000, metricAttributes);
  }
}

/** Uma chamada a um provedor: span filho do pedido e as métricas de inferência da convenção GenAI. */
class AttemptSpan implements AttemptTracker {
  private readonly span: Span;
  private readonly started = performance.now();
  private readonly model: CatalogModel;
  /** Atributos que também vão nas métricas, com cardinalidade baixa. */
  private readonly metricAttributes: Attributes;
  private responseModel?: string;
  private finishReason?: string;
  private inputTokens?: number;
  private outputTokens?: number;
  /** O provedor não informou os tokens de saída e `outputTokens` é a estimativa do gateway. */
  private outputEstimated = false;
  private firstChunk?: number;
  private lastChunkAt = 0;
  private readonly chunkGaps: number[] = [];
  private text = "";
  private ended = false;

  constructor(
    private readonly core: Core,
    parent: Context,
    userId: string,
    attempt: { model: CatalogModel; provider: Provider; call: ProviderCall; stream: boolean },
    private readonly outputFilter: (text: string) => string,
  ) {
    this.model = attempt.model;
    const server = attempt.provider.server;
    this.metricAttributes = {
      "gen_ai.operation.name": CHAT_OPERATION,
      "gen_ai.provider.name": genAiProviderName(attempt.model.provider),
      "gen_ai.request.model": attempt.call.model,
    };
    if (server) {
      this.metricAttributes["server.address"] = server.address;
      this.metricAttributes["server.port"] = server.port;
    }
    const attributes: Attributes = {
      ...this.metricAttributes,
      "gen_ai.request.max_tokens": attempt.call.maxTokens,
      "gateway.model.id": attempt.model.id,
    };
    if (attempt.call.temperature !== undefined) attributes["gen_ai.request.temperature"] = attempt.call.temperature;
    if (attempt.stream) attributes["gen_ai.request.stream"] = true;
    if (userId) attributes["user.id"] = userId;
    // As mensagens que vão ao provedor já passaram pelos guardrails de entrada.
    if (core.captureContent) attributes["gen_ai.input.messages"] = inputMessagesJson(attempt.call.messages);
    // CLIENT para uma API remota. O mock roda no próprio processo, então é INTERNAL.
    const kind = server ? SpanKind.CLIENT : SpanKind.INTERNAL;
    this.span = core.tracer.startSpan(`${CHAT_OPERATION} ${attempt.call.model}`, { kind, attributes }, parent);
  }

  completed(result: CompletionResult): void {
    this.responseModel = result.upstreamModel;
    this.finishReason = result.finishReason;
    this.inputTokens = result.promptTokens;
    this.outputTokens = result.completionTokens;
    this.outputEstimated = result.completionTokensEstimated === true;
    if (this.core.captureContent) this.text = result.content;
  }

  streamed(event: StreamEvent): void {
    const now = performance.now();
    if (this.firstChunk === undefined) {
      this.firstChunk = (now - this.started) / 1000;
    } else if (event.type !== "done") {
      this.chunkGaps.push((now - this.lastChunkAt) / 1000);
    }
    this.lastChunkAt = now;
    if (event.type !== "done") {
      if (event.type === "delta" && this.core.captureContent) this.text += event.text;
      return;
    }
    this.responseModel = event.upstreamModel;
    this.finishReason = event.finishReason;
    this.inputTokens = event.promptTokens;
    this.outputTokens = event.completionTokens;
    this.outputEstimated = event.completionTokensEstimated === true;
  }

  end(error?: unknown): void {
    if (this.ended) return;
    this.ended = true;
    if (error instanceof ProviderError && error.usage) {
      this.inputTokens = error.usage.promptTokens;
      this.outputTokens = error.usage.completionTokens;
    }
    const errorType = error === undefined ? undefined : attemptErrorType(error);
    const outcome =
      error === undefined
        ? "ok"
        : error instanceof GatewayError && error.code === "client_closed"
          ? "cancelled"
          : "error";
    this.finishSpan(outcome, error, errorType);
    this.recordMetrics(outcome, errorType);
  }

  private finishSpan(outcome: string, error: unknown, errorType: string | undefined): void {
    const span = this.span;
    if (this.responseModel) span.setAttribute("gen_ai.response.model", this.responseModel);
    // Sem o motivo do provedor, a tentativa que falhou ou foi cancelada leva `error`, como pede a
    // convenção para a geração que falhou, foi cancelada ou terminou antes do evento final.
    const finishReason = this.finishReason ?? (outcome === "ok" ? undefined : "error");
    if (finishReason) span.setAttribute("gen_ai.response.finish_reasons", [finishReason]);
    if (this.inputTokens !== undefined && this.outputTokens !== undefined) {
      span.setAttributes({
        "gen_ai.usage.input_tokens": this.inputTokens,
        "gen_ai.usage.output_tokens": this.outputTokens,
        "gateway.cost_usd": nanoToUsd(
          costNano(this.model.inputPerMillion, this.model.outputPerMillion, this.inputTokens, this.outputTokens),
        ),
      });
      if (this.outputEstimated) span.setAttribute("gateway.usage.output_tokens_estimated", true);
    }
    if (this.firstChunk !== undefined) span.setAttribute("gen_ai.response.time_to_first_chunk", this.firstChunk);
    // A resposta gravada passa pelos mesmos guardrails de saída que o cliente recebe.
    if (this.text) span.setAttribute("gen_ai.output.messages", outputMessagesJson(this.outputFilter(this.text)));
    span.setAttribute("gateway.attempt.outcome", outcome);
    if (errorType !== undefined) span.setAttribute("error.type", errorType);
    // A chamada cancelada porque o cliente saiu não falhou: fica sem status de erro, como o pedido.
    if (errorType !== undefined && outcome !== "cancelled") {
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorSummary(error) });
    }
    span.end();
  }

  private recordMetrics(outcome: string, errorType: string | undefined): void {
    const { instruments } = this.core;
    // Na convenção, as métricas de pedaço e os contadores de uso não têm error.type. A duração e os
    // histogramas de tokens por operação têm, quando houve erro.
    const withoutErrorType: Attributes = { ...this.metricAttributes };
    if (this.responseModel) withoutErrorType["gen_ai.response.model"] = this.responseModel;
    const attributes: Attributes = { ...withoutErrorType };
    if (errorType !== undefined) attributes["error.type"] = errorType;
    // As métricas de uso só levam o que o provedor informou: a estimativa do gateway vale 0 no
    // histograma e fica fora do contador, como pede a convenção sem a contagem do provedor. O
    // contador soma também o uso de uma tentativa que falhou depois de recebê-lo.
    const outputTokens = this.outputEstimated ? undefined : this.outputTokens;
    instruments.inferenceDuration.record((performance.now() - this.started) / 1000, attributes);
    instruments.inputTokens.record(this.inputTokens ?? 0, attributes);
    instruments.outputTokens.record(outputTokens ?? 0, attributes);
    const usage: Attributes = { ...withoutErrorType, "gen_ai.token.modality": "text" };
    if (this.inputTokens) instruments.usageInputTokens.add(this.inputTokens, usage);
    if (outputTokens) instruments.usageOutputTokens.add(outputTokens, usage);
    if (this.firstChunk !== undefined) instruments.timeToFirstChunk.record(this.firstChunk, withoutErrorType);
    for (const gap of this.chunkGaps) instruments.timePerOutputChunk.record(gap, withoutErrorType);
    const attemptAttributes: Attributes = {
      "gen_ai.provider.name": this.metricAttributes["gen_ai.provider.name"],
      "gateway.model.id": this.model.id,
      "gateway.attempt.outcome": outcome,
    };
    if (errorType !== undefined) attemptAttributes["error.type"] = errorType;
    instruments.attempts.add(1, attemptAttributes);
  }
}
