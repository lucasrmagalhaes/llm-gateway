import { randomUUID } from "node:crypto";
import type { CacheHit, CacheLookup, ResponseCache } from "../cache/cache.js";
import type { Catalog } from "../catalog.js";
import type { AppConfig } from "../config.js";
import { GatewayError, ProviderError } from "../errors.js";
import { addCounts, type Guardrails, type RedactionCounts, StreamRedactor } from "../guardrails/guardrails.js";
import type { Metrics } from "../metrics/metrics.js";
import { buildLangfuseBatch, sendLangfuse } from "../observability/langfuse.js";
import { type InterruptedStream, NOOP_TRACE, type RequestTrace } from "../observability/telemetry.js";
import type { FetchImpl } from "../providers/http.js";
import type { BudgetService, Reservation } from "../quota/budget.js";
import type { BreakerRegistry, Clock } from "../routing/circuit-breaker.js";
import {
  completeWithFallback,
  effectiveMaxTokens,
  failedCostNano,
  type RouteOptions,
  resolveChain,
  type StreamRoute,
  streamWithFallback,
} from "../routing/router.js";
import type {
  ApiKey,
  Attempt,
  CacheKind,
  CatalogModel,
  ChatMessage,
  CompletionResult,
  Provider,
  StreamEvent,
} from "../types.js";
import { costNano, nanoToUsd } from "../util/money.js";
import { estimatePromptTokens } from "../util/tokens.js";

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
}

export interface ChatHeaders {
  fallback?: string;
  cache?: string;
}

export interface ChatResult {
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

export interface ChatStreamResult {
  headers: Record<string, string>;
  /** Quadros de Server-Sent Events já serializados, terminando em `data: [DONE]`. */
  frames: AsyncGenerator<string>;
}

export interface ChatDeps {
  config: AppConfig;
  catalog: Catalog;
  cache: ResponseCache;
  budget: BudgetService;
  guardrails: Guardrails;
  metrics: Metrics;
  providers: Map<string, Provider>;
  breakers: BreakerRegistry;
  clock: Clock;
  fetchImpl: FetchImpl;
  onObservationError?: (error: unknown) => void;
}

interface RateInfo {
  limit: number;
  remaining: number;
}

/** Tudo que os dois caminhos (resposta inteira e streaming) decidem antes de chamar um provedor. */
interface Prepared {
  rpm: RateInfo;
  messages: ChatMessage[];
  redactions: number;
  redactionTypes: RedactionCounts;
  cacheEnabled: boolean;
  lookup: CacheLookup;
  route: RouteOptions;
}

/** O que descreve um pedido atendido, venha do cache ou de um provedor. */
interface Outcome {
  result: CompletionResult;
  servedModel: string;
  cache: CacheKind;
  score?: number;
  costNano: number;
  savedNano: number;
  fellback: boolean;
  attempts: Attempt[];
  redactions: number;
  redactionTypes: RedactionCounts;
  latencyMs: number;
  /** Só em streaming atendido por provedor: tempo até o primeiro evento dele. */
  ttftMs?: number;
}

function cacheFlags(header: string | undefined, config: AppConfig): { allowExact: boolean; allowSemantic: boolean } {
  const value = header?.trim().toLowerCase();
  if (value === "off" || value === "false") return { allowExact: false, allowSemantic: false };
  // O cabeçalho só restringe. Ele não liga um cache que o operador desligou.
  if (value === "exact") return { allowExact: config.exactCacheEnabled, allowSemantic: false };
  if (value === "semantic") return { allowExact: false, allowSemantic: config.semanticCacheEnabled };
  return {
    allowExact: config.exactCacheEnabled,
    allowSemantic: config.semanticCacheEnabled,
  };
}

/**
 * Reserva pelo modelo mais caro da cadeia, porque ainda não se sabe qual vai atender.
 * Só conta os modelos cujo provedor está configurado, que são os que o router vai tentar.
 * Se nenhum estiver, usa a cadeia inteira. Usa o limite que de fato vai ao provedor, com o piso
 * de minOutputTokens.
 */
function estimateUsd(
  chain: CatalogModel[],
  providers: Map<string, Provider>,
  messages: ChatMessage[],
  maxTokens: number,
): number {
  const promptTokens = estimatePromptTokens(messages);
  const configured = chain.filter((model) => providers.get(model.provider)?.isConfigured());
  return Math.max(
    ...(configured.length > 0 ? configured : chain).map(
      (model) =>
        (promptTokens * model.inputPerMillion + effectiveMaxTokens(model, maxTokens) * model.outputPerMillion) /
        1_000_000,
    ),
  );
}

/** Pedido que nenhum provedor atendeu. A reserva volta, menos o que alguma tentativa já gastou. */
async function settleFailure(deps: ChatDeps, reservation: Reservation, error: unknown): Promise<void> {
  const spentNano = error instanceof GatewayError ? failedCostNano(error.attempts) : 0;
  if (spentNano > 0) await deps.budget.adjust(reservation, nanoToUsd(spentNano));
  else await deps.budget.refund(reservation);
}

function modelCostNano(model: CatalogModel, promptTokens: number, completionTokens: number): number {
  return costNano(model.inputPerMillion, model.outputPerMillion, promptTokens, completionTokens);
}

async function prepare(
  deps: ChatDeps,
  apiKey: ApiKey,
  request: ChatRequest,
  headers: ChatHeaders,
  trace: RequestTrace,
): Promise<Prepared> {
  const rpm = await deps.budget.assertRpm(apiKey);
  const inspected = deps.guardrails.inspectInput(request.messages);
  const temperature = request.temperature ?? 0;
  const maxTokens = request.maxTokens ?? deps.config.defaultMaxTokens;
  const flags = cacheFlags(headers.cache, deps.config);
  const { requested, chain } = resolveChain(deps.catalog, request.model, headers.fallback, {
    allowMockFallback: deps.config.mockFallbackEnabled,
  });
  if (chain.length === 0) {
    // Só acontece com o modelo auto quando o mock não pode ser reserva e não sobrou modelo real.
    throw new GatewayError(
      503,
      "Nenhum provedor atendeu o pedido. Nenhum provedor esta configurado.",
      "api_error",
      "providers_unavailable",
    );
  }
  return {
    rpm,
    messages: inspected.messages,
    redactions: inspected.redactions,
    redactionTypes: inspected.byType,
    cacheEnabled: flags.allowExact || flags.allowSemantic,
    lookup: {
      tenantId: apiKey.id,
      modelId: requested.id,
      temperature,
      maxTokens,
      messages: inspected.messages,
      allowExact: flags.allowExact,
      allowSemantic: flags.allowSemantic,
    },
    route: {
      requested,
      chain,
      messages: inspected.messages,
      temperature,
      maxTokens,
      providers: deps.providers,
      breakers: deps.breakers,
      timeoutMs: deps.config.providerTimeoutMs,
      // O texto que a telemetria grava passa pelos mesmos guardrails de saída da resposta.
      observer: trace.attempts((text) => deps.guardrails.inspectOutput(text).content),
      onObserverError: deps.onObservationError,
    },
  };
}

async function lookupCache(deps: ChatDeps, trace: RequestTrace, prepared: Prepared): Promise<CacheHit | null> {
  const started = performance.now();
  const hit = await deps.cache.lookup(prepared.lookup);
  trace.cacheResult(prepared.messages, hit, started);
  return hit;
}

function hitOutcome(hit: CacheHit, prepared: Prepared, started: number): Outcome {
  return {
    result: hit.stored,
    servedModel: hit.stored.modelId,
    cache: hit.kind,
    score: hit.score,
    costNano: 0,
    savedNano: costNano(
      hit.stored.inputPerMillion,
      hit.stored.outputPerMillion,
      hit.stored.promptTokens,
      hit.stored.completionTokens,
    ),
    fellback: false,
    attempts: [],
    redactions: prepared.redactions,
    redactionTypes: prepared.redactionTypes,
    latencyMs: Math.max(0, performance.now() - started),
  };
}

/** Métricas, telemetria e Langfuse de um pedido atendido. */
function recordSuccess(
  deps: ChatDeps,
  trace: RequestTrace,
  apiKey: ApiKey,
  request: ChatRequest,
  messages: ChatMessage[],
  outcome: Outcome,
): void {
  deps.metrics.record({
    ok: true,
    latencyMs: outcome.latencyMs,
    provider: outcome.result.provider,
    cache: outcome.cache,
    costNano: outcome.costNano,
    savedNano: outcome.savedNano,
    fellback: outcome.fellback,
    redactions: outcome.redactions,
    redactionTypes: outcome.redactionTypes,
    attempts: outcome.attempts,
    model: outcome.servedModel,
    promptTokens: outcome.result.promptTokens,
    completionTokens: outcome.result.completionTokens,
    ttftMs: outcome.ttftMs,
  });
  trace.succeed(outcome);
  void publishLangfuse(deps, apiKey, request, messages, outcome);
}

/** Pedido recusado ou que falhou antes de qualquer resposta. */
function recordRejection(deps: ChatDeps, error: unknown, redactions: number, started: number): void {
  if (!(error instanceof GatewayError)) return;
  deps.metrics.record({
    ok: false,
    latencyMs: Math.max(0, performance.now() - started),
    provider: "none",
    cache: "miss",
    costNano: failedCostNano(error.attempts),
    savedNano: 0,
    fellback: false,
    redactions,
    attempts: error.attempts ?? [],
    quotaRejected: error.statusCode === 429,
    blocked: error.code === "guardrail_blocked",
  });
}

export async function handleChat(
  deps: ChatDeps,
  apiKey: ApiKey,
  request: ChatRequest,
  headers: ChatHeaders,
  /** Telemetria do pedido. O span do servidor é fechado por quem chamou, inclusive nos erros. */
  trace: RequestTrace = NOOP_TRACE,
): Promise<ChatResult> {
  const started = performance.now();
  let redactions = 0;
  try {
    const prepared = await prepare(deps, apiKey, request, headers, trace);
    redactions = prepared.redactions;

    const hit = prepared.cacheEnabled ? await lookupCache(deps, trace, prepared) : null;
    let outcome: Outcome;
    if (hit) {
      outcome = hitOutcome(hit, prepared, started);
    } else {
      const { route } = prepared;
      const reservation = await deps.budget.reserve(
        apiKey,
        estimateUsd(route.chain, deps.providers, prepared.messages, route.maxTokens),
      );
      try {
        const routed = await completeWithFallback(route);
        const output = deps.guardrails.inspectOutput(routed.result.content);
        redactions += output.redactions;
        const redactionTypes = addCounts({ ...prepared.redactionTypes }, output.byType);
        const result: CompletionResult = { ...routed.result, content: output.content };
        const actualNano =
          modelCostNano(routed.model, result.promptTokens, result.completionTokens) + failedCostNano(routed.attempts);
        await deps.budget.adjust(reservation, nanoToUsd(actualNano));
        if (!routed.fellback && prepared.cacheEnabled) {
          await deps.cache.save(prepared.lookup, routed.model, result);
        }
        outcome = {
          result,
          servedModel: routed.model.id,
          cache: "miss",
          costNano: actualNano,
          savedNano: 0,
          fellback: routed.fellback,
          attempts: routed.attempts,
          redactions,
          redactionTypes,
          latencyMs: Math.max(0, performance.now() - started),
        };
      } catch (error) {
        await settleFailure(deps, reservation, error);
        throw error;
      }
    }

    recordSuccess(deps, trace, apiKey, request, prepared.messages, outcome);
    const body = {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: outcome.servedModel,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: outcome.result.content },
          finish_reason: outcome.result.finishReason,
        },
      ],
      usage: usageBody(outcome.result),
      gateway: gatewayBody(request, outcome),
    };
    return {
      body,
      headers: {
        ...baseHeaders(outcome.result.provider, outcome.cache, prepared.rpm),
        "x-gateway-cost-usd": String(nanoToUsd(outcome.costNano)),
        "x-gateway-cost-saved-usd": String(nanoToUsd(outcome.savedNano)),
        "x-gateway-latency-ms": String(outcome.latencyMs),
      },
    };
  } catch (error) {
    recordRejection(deps, error, redactions, started);
    throw error;
  }
}

/**
 * Caminho com `stream: true`. Até o primeiro pedaço chegar, tudo funciona como no caminho comum:
 * cota, guardrails, cache e fallback, e um erro vira uma resposta JSON normal.
 * Depois do primeiro pedaço a resposta já é 200, então uma falha vira um quadro `error` no stream.
 * Cota, cache e métricas são acertados quando o stream termina.
 */
export async function handleChatStream(
  deps: ChatDeps,
  apiKey: ApiKey,
  request: ChatRequest,
  headers: ChatHeaders,
  /** Abortado quando o cliente fecha a conexão. Cancela a chamada ao provedor e acerta a cota. */
  disconnect: AbortSignal,
  /** Telemetria do pedido. Depois do primeiro pedaço, o span do servidor fecha com o fim do stream. */
  trace: RequestTrace = NOOP_TRACE,
): Promise<ChatStreamResult> {
  const started = performance.now();
  let redactions = 0;
  try {
    const prepared = await prepare(deps, apiKey, request, headers, trace);
    redactions = prepared.redactions;
    const chunk = chunkFactory();

    const hit = prepared.cacheEnabled ? await lookupCache(deps, trace, prepared) : null;
    if (hit) {
      const outcome = hitOutcome(hit, prepared, started);
      recordSuccess(deps, trace, apiKey, request, prepared.messages, outcome);
      return {
        headers: baseHeaders(outcome.result.provider, outcome.cache, prepared.rpm),
        frames: (async function* cachedFrames() {
          yield chunk(outcome.servedModel, { role: "assistant", content: "" });
          yield chunk(outcome.servedModel, { content: outcome.result.content });
          yield finalChunk(chunk, request, outcome);
          yield DONE_FRAME;
        })(),
      };
    }

    const { route } = prepared;
    const reservation = await deps.budget.reserve(
      apiKey,
      estimateUsd(route.chain, deps.providers, prepared.messages, route.maxTokens),
    );
    let routed: StreamRoute;
    try {
      routed = await streamWithFallback({ ...route, signal: disconnect });
    } catch (error) {
      await settleFailure(deps, reservation, error);
      throw error;
    }

    const ttftMs = Math.max(0, performance.now() - started);
    const live = new LiveStream({
      deps,
      trace,
      apiKey,
      request,
      prepared,
      reservation,
      routed,
      disconnect,
      started,
      ttftMs,
      chunk,
    });
    return { headers: baseHeaders(routed.provider, "miss", prepared.rpm), frames: live.frames() };
  } catch (error) {
    recordRejection(deps, error, redactions, started);
    throw error;
  }
}

interface LiveContext {
  deps: ChatDeps;
  trace: RequestTrace;
  apiKey: ApiKey;
  request: ChatRequest;
  prepared: Prepared;
  reservation: Reservation;
  routed: StreamRoute;
  disconnect: AbortSignal;
  started: number;
  ttftMs: number;
  chunk: ChunkFactory;
}

/** Um stream já comprometido com um provedor: repassa os pedaços e acerta as contas no fim. */
class LiveStream {
  /** Texto bruto do provedor, base da estimativa de custo de um stream interrompido. */
  private raw = "";
  private redactions: number;
  private readonly redactionTypes: RedactionCounts;
  private started = false;
  private settled = false;

  constructor(private readonly context: LiveContext) {
    this.redactions = context.prepared.redactions;
    this.redactionTypes = { ...context.prepared.redactionTypes };
    // Se o cliente desistir antes de o corpo do gerador começar a rodar, o finally dele nunca
    // executa. Este ouvinte garante o acerto de contas nesse caso.
    context.disconnect.addEventListener(
      "abort",
      () => {
        if (!this.started) void this.settleInterrupted(new Error("stream cancelado pelo cliente"), "client_closed");
      },
      { once: true },
    );
    if (context.disconnect.aborted) {
      void this.settleInterrupted(new Error("stream cancelado pelo cliente"), "client_closed");
    }
  }

  /**
   * Stream interrompido, pelo provedor ou pelo cliente. O provedor cobra o que já gerou,
   * então a reserva é ajustada para o uso informado, ou uma estimativa do parcial, em vez de ser devolvida inteira.
   */
  private async settleInterrupted(cause: unknown, reason: InterruptedStream["reason"]): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    const { deps, prepared, reservation, routed, trace, started } = this.context;
    let partialNano = 0;
    try {
      await routed.events.return(undefined);
      const { promptTokens, completionTokens } = (cause instanceof ProviderError && cause.usage) || {
        promptTokens: estimatePromptTokens(prepared.messages),
        completionTokens: Math.ceil(this.raw.length / 4),
      };
      partialNano = modelCostNano(routed.model, promptTokens, completionTokens) + failedCostNano(routed.attempts);
      await deps.budget.adjust(reservation, nanoToUsd(partialNano));
      deps.metrics.record({
        ok: false,
        latencyMs: Math.max(0, performance.now() - started),
        provider: routed.provider,
        cache: "miss",
        costNano: partialNano,
        savedNano: 0,
        fellback: routed.fellback,
        redactions: this.redactions,
        redactionTypes: this.redactionTypes,
        attempts: routed.attempts,
        model: routed.model.id,
        promptTokens,
        completionTokens,
        ttftMs: this.context.ttftMs,
      });
    } finally {
      trace.interrupt(
        {
          provider: routed.provider,
          servedModel: routed.model.id,
          fellback: routed.fellback,
          attempts: routed.attempts,
          costNano: partialNano,
          ttftMs: this.context.ttftMs,
          redactions: this.redactions,
          reason,
        },
        cause,
      );
    }
  }

  async *frames(): AsyncGenerator<string> {
    const { deps, trace, apiKey, request, prepared, reservation, routed, disconnect, started, chunk } = this.context;
    if (this.settled) return;
    this.started = true;
    const model = routed.model;
    // No modo block a resposta só pode ser liberada inteira, então o texto é retido até o fim.
    const mode = deps.guardrails.mode;
    const redactor = mode === "redact" ? new StreamRedactor() : null;
    let content = "";
    let finished = false;
    let failure: unknown;

    try {
      yield chunk(model.id, { role: "assistant", content: "" });
      let done: Extract<StreamEvent, { type: "done" }> | undefined;
      for await (const event of routed.events) {
        if (event.type === "done") {
          done = event;
          continue;
        }
        // O gateway ainda recusa tools no pedido, então nenhum provedor emite chamada aqui.
        if (event.type !== "delta") continue;
        this.raw += event.text;
        const visible = mode === "block" ? "" : redactor ? redactor.push(event.text) : event.text;
        if (visible) {
          content += visible;
          yield chunk(model.id, { content: visible });
        }
      }

      let tail = "";
      if (mode === "block") {
        const output = deps.guardrails.inspectOutput(this.raw);
        this.redactions += output.redactions;
        addCounts(this.redactionTypes, output.byType);
        tail = output.content;
      } else if (redactor) {
        tail = redactor.flush();
        this.redactions += redactor.redactions;
        addCounts(this.redactionTypes, redactor.byType);
      }
      if (tail) {
        content += tail;
        yield chunk(model.id, { content: tail });
      }

      const result: CompletionResult = {
        content,
        finishReason: done?.finishReason ?? "stop",
        promptTokens: done?.promptTokens ?? estimatePromptTokens(prepared.messages),
        completionTokens: done?.completionTokens ?? Math.max(1, Math.ceil(this.raw.length / 4)),
        provider: routed.provider,
        upstreamModel: done?.upstreamModel ?? model.upstreamModel,
      };
      const actualNano =
        modelCostNano(model, result.promptTokens, result.completionTokens) + failedCostNano(routed.attempts);
      await deps.budget.adjust(reservation, nanoToUsd(actualNano));
      if (!routed.fellback && prepared.cacheEnabled) {
        await deps.cache.save(prepared.lookup, model, result);
      }
      const outcome: Outcome = {
        result,
        servedModel: model.id,
        cache: "miss",
        costNano: actualNano,
        savedNano: 0,
        fellback: routed.fellback,
        attempts: routed.attempts,
        redactions: this.redactions,
        redactionTypes: this.redactionTypes,
        latencyMs: Math.max(0, performance.now() - started),
        ttftMs: this.context.ttftMs,
      };
      recordSuccess(deps, trace, apiKey, request, prepared.messages, outcome);
      this.settled = true;
      finished = true;
      yield finalChunk(chunk, request, outcome);
      yield DONE_FRAME;
    } catch (error) {
      failure = error;
      if (!disconnect.aborted && !finished) {
        // O que estava retido pelo redator já foi gerado: sai, redigido, antes do aviso de erro.
        const tail = redactor?.flush();
        if (tail) yield chunk(model.id, { content: tail });
        const message = error instanceof Error ? error.message : "Falha no stream.";
        yield sseFrame({ error: { message, type: "api_error", code: "upstream_stream_error" } });
      }
    } finally {
      if (!finished) {
        // Sem erro do provedor, quem parou de ler foi o cliente.
        const byClient = failure === undefined || disconnect.aborted;
        await this.settleInterrupted(
          failure ?? new Error("stream cancelado pelo cliente"),
          byClient ? "client_closed" : "upstream_stream_error",
        );
      }
    }
  }
}

const DONE_FRAME = "data: [DONE]\n\n";

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

type ChunkFactory = (model: string, delta: Record<string, unknown>, extra?: Record<string, unknown>) => string;

/** Todos os pedaços de uma resposta compartilham id e created, como na API da OpenAI. */
function chunkFactory(): ChunkFactory {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  return (model, delta, extra = {}) =>
    sseFrame({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
      ...extra,
    });
}

/** Último pedaço: motivo de parada, uso de tokens e o objeto gateway com custo e cache. */
function finalChunk(chunk: ChunkFactory, request: ChatRequest, outcome: Outcome): string {
  return chunk(
    outcome.servedModel,
    {},
    {
      choices: [{ index: 0, delta: {}, finish_reason: outcome.result.finishReason }],
      usage: usageBody(outcome.result),
      gateway: gatewayBody(request, outcome),
    },
  );
}

function baseHeaders(provider: string, cache: CacheKind, rpm: RateInfo): Record<string, string> {
  return {
    "x-gateway-provider": provider,
    "x-gateway-cache": cache,
    "x-ratelimit-limit-requests": String(rpm.limit),
    "x-ratelimit-remaining-requests": String(rpm.remaining),
  };
}

function usageBody(result: CompletionResult): Record<string, number> {
  return {
    prompt_tokens: result.promptTokens,
    completion_tokens: result.completionTokens,
    total_tokens: result.promptTokens + result.completionTokens,
  };
}

function gatewayBody(request: ChatRequest, outcome: Outcome): Record<string, unknown> {
  return {
    provider: outcome.result.provider,
    requested_model: request.model,
    served_model: outcome.servedModel,
    upstream_model: outcome.result.upstreamModel,
    cache: outcome.cache,
    semantic_score: outcome.score ?? null,
    fellback: outcome.fellback,
    attempts: outcome.attempts.map((attempt) => `${attempt.modelId}:${attempt.outcome}`),
    cost_usd: nanoToUsd(outcome.costNano),
    cost_saved_usd: nanoToUsd(outcome.savedNano),
    latency_ms: outcome.latencyMs,
    ...(outcome.ttftMs === undefined ? {} : { ttft_ms: outcome.ttftMs }),
    redactions: outcome.redactions,
    redactions_by_type: outcome.redactionTypes,
  };
}

function publishLangfuse(
  deps: ChatDeps,
  apiKey: ApiKey,
  request: ChatRequest,
  messages: ChatMessage[],
  outcome: Outcome,
): Promise<void> {
  // Com LANGFUSE_EXPORT=otlp os traces chegam ao Langfuse pelo OpenTelemetry. Mandar também pela
  // ingestão duplicaria cada pedido.
  if (deps.config.langfuseExport !== "ingestion") return Promise.resolve();
  if (!deps.config.langfusePublicKey || !deps.config.langfuseSecretKey) return Promise.resolve();
  const sendContent = deps.config.langfuseSendContent;
  const batch = buildLangfuseBatch({
    traceId: randomUUID(),
    generationId: randomUUID(),
    now: new Date(deps.clock()).toISOString(),
    userId: apiKey.userId,
    model: request.model,
    provider: outcome.result.provider,
    cache: outcome.cache,
    latencyMs: outcome.latencyMs,
    promptTokens: outcome.result.promptTokens,
    completionTokens: outcome.result.completionTokens,
    costUsd: nanoToUsd(outcome.costNano),
    messages: sendContent ? messages : undefined,
    output: sendContent ? outcome.result.content : undefined,
  });
  return sendLangfuse({
    baseUrl: deps.config.langfuseBaseUrl,
    publicKey: deps.config.langfusePublicKey,
    secretKey: deps.config.langfuseSecretKey,
    batch,
    fetchImpl: deps.fetchImpl,
  }).catch((error: unknown) => {
    deps.onObservationError?.(error);
  });
}
