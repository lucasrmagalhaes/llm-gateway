import { randomUUID } from "node:crypto";
import { type CacheHit, type CacheLookup, exactCacheKey, type ResponseCache } from "../cache/cache.js";
import type { Catalog } from "../catalog.js";
import type { AppConfig } from "../config.js";
import { GatewayError, ProviderError } from "../errors.js";
import {
  addCounts,
  type Guardrails,
  isJson,
  type RedactionCounts,
  StreamRedactor,
  WITHHELD,
} from "../guardrails/guardrails.js";
import type { Metrics } from "../metrics/metrics.js";
import { buildLangfuseBatch, sendLangfuse } from "../observability/langfuse.js";
import { type InterruptedStream, NOOP_TRACE, type RequestTrace } from "../observability/telemetry.js";
import type { FetchImpl } from "../providers/http.js";
import type { BudgetService, Reservation } from "../quota/budget.js";
import type { BreakerRegistry, Clock } from "../routing/circuit-breaker.js";
import {
  assertSupported,
  completeWithFallback,
  effectiveMaxTokens,
  failedCostNano,
  ignoredParameters,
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
  FinishReason,
  GenerationOptions,
  Provider,
  StreamEvent,
  ToolCall,
} from "../types.js";
import { costNano, nanoToUsd } from "../util/money.js";
import { estimatePromptTokens, outputChars } from "../util/tokens.js";
import type { CallStateStore } from "./call-state.js";
import { Broadcast, type InFlight, SharedStream } from "./in-flight.js";

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  options: GenerationOptions;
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
  frames: AsyncIterable<string> | Iterable<string>;
}

export interface ChatDeps {
  config: AppConfig;
  catalog: Catalog;
  cache: ResponseCache;
  budget: BudgetService;
  guardrails: Guardrails;
  callState: CallStateStore;
  /** Pedidos iguais em andamento, separados porque um stream não serve quem quer a resposta inteira. */
  completions: InFlight<Promise<Outcome>>;
  streams: InFlight<SharedStream<OpenedStream>>;
  metrics: Metrics;
  providers: Map<string, Provider>;
  breakers: BreakerRegistry;
  clock: Clock;
  fetchImpl: FetchImpl;
  onObservationError?: (error: unknown) => void;
  /** Falha de uma tentativa, para o log do pedido. */
  onProviderError?: RouteOptions["onProviderError"];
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
export interface Outcome {
  result: CompletionResult;
  servedModel: string;
  cache: CacheKind;
  score?: number;
  costNano: number;
  savedNano: number;
  fellback: boolean;
  attempts: Attempt[];
  /** Parâmetros que o modelo que atendeu não usou. */
  ignored: string[];
  redactions: number;
  redactionTypes: RedactionCounts;
  latencyMs: number;
  /** Só em streaming atendido por provedor: tempo até o primeiro evento dele. */
  ttftMs?: number;
  /** Só em streaming: a resposta terminou, mas o cliente deste pedido já tinha ido embora. */
  interrupted?: boolean;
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
 * Só conta os modelos que o router vai tentar: com provedor configurado e que aceitam o pedido.
 * Se nenhum estiver, usa a cadeia inteira. Usa o limite que de fato vai ao provedor, com o piso
 * de minOutputTokens.
 */
function estimateUsd({ chain, providers, messages, maxTokens, options, requestedOptions }: RouteOptions): number {
  const promptTokens = estimatePromptTokens(messages, options.tools);
  const eligible = chain.filter((model) => {
    const provider = providers.get(model.provider);
    return provider?.isConfigured() && !provider.unsupported(model, requestedOptions);
  });
  return Math.max(
    ...(eligible.length > 0 ? eligible : chain).map(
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
  stream: boolean,
  trace: RequestTrace,
): Promise<Prepared> {
  const rpm = await deps.budget.assertRpm(apiKey);
  const inspected = deps.guardrails.inspectInput(request.messages, request.options);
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
  const { options } = inspected;
  const route: RouteOptions = {
    requested,
    chain,
    messages: await deps.callState.recall(apiKey.id, inspected.messages),
    temperature,
    maxTokens,
    options,
    requestedOptions: { ...options, temperature: request.temperature, stream },
    providers: deps.providers,
    breakers: deps.breakers,
    timeoutMs: deps.config.providerTimeoutMs,
    // O texto que a telemetria grava passa pelos mesmos guardrails de saída da resposta.
    observer: trace.attempts((text) => deps.guardrails.inspectOutput(text).content),
    onObserverError: deps.onObservationError,
    onProviderError: deps.onProviderError,
  };
  assertSupported(route);
  // Duas perguntas parecidas pedem a mesma ferramenta com argumentos diferentes. Só a igualdade serve aqui.
  const allowSemantic = flags.allowSemantic && !options.tools;
  return {
    rpm,
    messages: inspected.messages,
    redactions: inspected.redactions,
    redactionTypes: inspected.byType,
    cacheEnabled: flags.allowExact || allowSemantic,
    lookup: {
      tenantId: apiKey.id,
      modelId: requested.id,
      temperature,
      maxTokens,
      messages: inspected.messages,
      options,
      allowExact: flags.allowExact,
      allowSemantic,
    },
    route,
  };
}

/**
 * O que fica fora do cache: resposta de reserva, resposta barrada pelo provedor e chamada com JSON inválido,
 * que repetiria o erro do modelo até a entrada vencer.
 */
function isCacheable(result: CompletionResult, fellback: boolean): boolean {
  if (fellback || result.finishReason === "content_filter") return false;
  return (result.toolCalls ?? []).every((call) => isJson(call.arguments));
}

interface VisibleOutput {
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  withheld: boolean;
  redactions: number;
  byType: RedactionCounts;
}

/** As chamadas que o cliente pode ver. Uma resposta barrada pelo provedor não deve ser executada. */
function visibleToolCalls(guardrails: Guardrails, calls: ToolCall[], finishReason: FinishReason): VisibleOutput {
  const { withheld, ...output } = guardrails.inspectToolCalls(finishReason === "content_filter" ? [] : calls);
  return { ...output, withheld, finishReason: withheld ? "content_filter" : finishReason };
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
    ignored: ignoredParameters(prepared.route, hit.stored.modelId),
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
    ok: !outcome.interrupted,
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
  if (!outcome.interrupted) trace.succeed(outcome);
  void publishLangfuse(deps, apiKey, request, messages, outcome);
}

/** Pedido que pegou carona numa chamada que não terminou para ele. */
function recordFollowerFailure(deps: ChatDeps, redactions: number, started: number): void {
  deps.metrics.record({
    ok: false,
    latencyMs: Math.max(0, performance.now() - started),
    provider: "none",
    cache: "coalesced",
    costNano: 0,
    savedNano: 0,
    fellback: false,
    redactions,
    attempts: [],
  });
}

/** Pedido recusado ou que falhou antes de qualquer resposta. */
function recordRejection(deps: ChatDeps, error: unknown, redactions: number, started: number, follower: boolean): void {
  if (!(error instanceof GatewayError)) return;
  // As tentativas e a recusa por cota já foram contadas no pedido que fez a chamada.
  if (follower) {
    recordFollowerFailure(deps, redactions, started);
    return;
  }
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

/**
 * Identifica pedidos que podem dividir a mesma chamada: os que o cache exato trataria como iguais, com as mesmas
 * reservas. A chave do cache inclui o cliente, então dois clientes nunca se juntam. Sem cache exato não há junção,
 * porque o pedido quis uma resposta nova.
 */
function flightKey({ lookup, route }: Prepared): string | undefined {
  if (!lookup.allowExact) return undefined;
  return JSON.stringify([
    exactCacheKey(lookup),
    lookup.allowSemantic,
    route.requestedOptions.temperature ?? null,
    route.chain.map((model) => model.id),
  ]);
}

/** O mesmo resultado visto por quem pegou carona: sem custo, com a economia do que não foi chamado de novo. */
function followerOutcome(shared: Outcome, prepared: Prepared, started: number): Outcome {
  const called = shared.cache === "miss";
  return {
    ...shared,
    cache: called ? "coalesced" : shared.cache,
    costNano: 0,
    savedNano: called ? shared.costNano : shared.savedNano,
    redactions: prepared.redactions,
    redactionTypes: prepared.redactionTypes,
    latencyMs: Math.max(0, performance.now() - started),
    ttftMs: undefined,
    interrupted: undefined,
  };
}

/** Procura no cache e, se não achar, chama o provedor e acerta as contas. */
async function answer(
  deps: ChatDeps,
  trace: RequestTrace,
  apiKey: ApiKey,
  prepared: Prepared,
  started: number,
): Promise<Outcome> {
  const hit = prepared.cacheEnabled ? await lookupCache(deps, trace, prepared) : null;
  if (hit) return hitOutcome(hit, prepared, started);

  const { route } = prepared;
  const reservation = await deps.budget.reserve(apiKey, estimateUsd(route));
  try {
    const routed = await completeWithFallback(route);
    const output = deps.guardrails.inspectOutput(routed.result.content);
    const tools = visibleToolCalls(deps.guardrails, routed.result.toolCalls ?? [], routed.result.finishReason);
    const redactionTypes = addCounts({ ...prepared.redactionTypes }, output.byType);
    addCounts(redactionTypes, tools.byType);
    const result: CompletionResult = {
      ...routed.result,
      content: tools.withheld ? WITHHELD : output.content,
      toolCalls: tools.toolCalls.length > 0 ? tools.toolCalls : undefined,
      finishReason: tools.finishReason,
    };
    const actualNano =
      modelCostNano(routed.model, result.promptTokens, result.completionTokens) + failedCostNano(routed.attempts);
    await deps.budget.adjust(reservation, nanoToUsd(actualNano));
    if (prepared.cacheEnabled && isCacheable(result, routed.fellback)) {
      await deps.cache.save(prepared.lookup, routed.model, result);
    }
    return {
      result,
      servedModel: routed.model.id,
      cache: "miss",
      costNano: actualNano,
      savedNano: 0,
      fellback: routed.fellback,
      attempts: routed.attempts,
      ignored: ignoredParameters(route, routed.model.id),
      redactions: prepared.redactions + output.redactions + tools.redactions,
      redactionTypes,
      latencyMs: Math.max(0, performance.now() - started),
    };
  } catch (error) {
    await settleFailure(deps, reservation, error);
    throw error;
  }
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
  let follower = false;
  try {
    const prepared = await prepare(deps, apiKey, request, headers, false, trace);
    redactions = prepared.redactions;

    const { flight, leader } = deps.completions.join(flightKey(prepared), (release) =>
      answer(deps, trace, apiKey, prepared, started).finally(release),
    );
    follower = !leader;
    const shared = await flight;
    const outcome = leader ? shared : followerOutcome(shared, prepared, started);

    await deps.callState.remember(apiKey.id, outcome.result.toolCalls);
    recordSuccess(deps, trace, apiKey, request, prepared.messages, outcome);
    const body = {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: outcome.servedModel,
      choices: [
        {
          index: 0,
          message: assistantMessage(outcome.result),
          finish_reason: outcome.result.finishReason,
        },
      ],
      usage: usageBody(outcome.result),
      gateway: gatewayBody(request, outcome),
    };
    return {
      body,
      headers: {
        ...baseHeaders(outcome.result.provider, outcome.cache, prepared.rpm, outcome.ignored),
        "x-gateway-cost-usd": String(nanoToUsd(outcome.costNano)),
        "x-gateway-cost-saved-usd": String(nanoToUsd(outcome.savedNano)),
        "x-gateway-latency-ms": String(outcome.latencyMs),
      },
    };
  } catch (error) {
    recordRejection(deps, error, redactions, started, follower);
    throw error;
  }
}

/** Como um stream começou: resposta pronta no cache, ou um provedor que já mandou o primeiro evento. */
export type OpenedStream = { hit: CacheHit } | { live: LiveStream };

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
  /** Abortado quando o cliente fecha a conexão. A chamada ao provedor é cancelada se não houver outro cliente nela. */
  disconnect: AbortSignal,
  /** Telemetria do pedido. Depois do primeiro pedaço, o span do servidor fecha com o fim do stream. */
  trace: RequestTrace = NOOP_TRACE,
): Promise<ChatStreamResult> {
  const started = performance.now();
  let redactions = 0;
  let follower = false;
  try {
    const prepared = await prepare(deps, apiKey, request, headers, true, trace);
    redactions = prepared.redactions;

    const context = { deps, trace, apiKey, request, prepared, disconnect, started };
    const { flight, leader } = deps.streams.join(
      flightKey(prepared),
      (release) => new SharedStream((signal) => openStream(context, signal, release), release),
    );
    follower = !leader;
    flight.attach(disconnect);
    const opened = await flight.opened;

    if ("hit" in opened) {
      const outcome = hitOutcome(opened.hit, prepared, started);
      await deps.callState.remember(apiKey.id, outcome.result.toolCalls);
      recordSuccess(deps, trace, apiKey, request, prepared.messages, outcome);
      return {
        headers: baseHeaders(outcome.result.provider, outcome.cache, prepared.rpm, outcome.ignored),
        frames: cachedFrames(request, outcome),
      };
    }
    const { live } = opened;
    const ignored = ignoredParameters(prepared.route, live.modelId);
    return {
      headers: baseHeaders(live.provider, leader ? "miss" : "coalesced", prepared.rpm, ignored),
      frames: liveFrames(live, request, disconnect, leader ? (outcome) => outcome : followStream(context, live)),
    };
  } catch (error) {
    recordRejection(deps, error, redactions, started, follower);
    throw error;
  }
}

/** Um pedido com streaming, do lado do cliente que o fez. */
interface StreamContext {
  deps: ChatDeps;
  trace: RequestTrace;
  apiKey: ApiKey;
  request: ChatRequest;
  prepared: Prepared;
  disconnect: AbortSignal;
  started: number;
}

async function openStream(context: StreamContext, signal: AbortSignal, release: () => void): Promise<OpenedStream> {
  const { deps, apiKey, prepared, started } = context;
  try {
    const hit = prepared.cacheEnabled ? await lookupCache(deps, context.trace, prepared) : null;
    if (hit) {
      release();
      return { hit };
    }
    const reservation = await deps.budget.reserve(apiKey, estimateUsd(prepared.route));
    let routed: StreamRoute;
    try {
      routed = await streamWithFallback({ ...prepared.route, signal });
    } catch (error) {
      await settleFailure(deps, reservation, error);
      throw error;
    }
    const ttftMs = Math.max(0, performance.now() - started);
    const live = new LiveStream({ ...context, reservation, routed, signal, ttftMs });
    void live.run().finally(release);
    return { live };
  } catch (error) {
    release();
    throw error;
  }
}

function* cachedFrames(request: ChatRequest, outcome: Outcome): Generator<string> {
  const chunk = chunkFactory();
  yield chunk(outcome.servedModel, { role: "assistant", content: "" });
  if (outcome.result.content) yield chunk(outcome.servedModel, { content: outcome.result.content });
  for (const delta of toolCallDeltas(outcome.result.toolCalls)) yield chunk(outcome.servedModel, delta);
  yield finalChunk(chunk, request, outcome);
  yield DONE_FRAME;
}

type LiveEvent =
  | { type: "delta"; delta: Record<string, unknown> }
  | { type: "end"; outcome: Outcome }
  | { type: "error"; message: string };

/** Os quadros de um cliente. Cada um tem o próprio id de resposta, mesmo dividindo a chamada. */
async function* liveFrames(
  live: LiveStream,
  request: ChatRequest,
  disconnect: AbortSignal,
  outcomeFor: (shared: Outcome | undefined) => Outcome | undefined,
): AsyncGenerator<string> {
  const chunk = chunkFactory();
  yield chunk(live.modelId, { role: "assistant", content: "" });
  for await (const event of live.events.read(disconnect)) {
    if (event.type === "delta") {
      yield chunk(live.modelId, event.delta);
    } else if (event.type === "error") {
      outcomeFor(undefined);
      yield sseFrame({ error: { message: event.message, type: "api_error", code: "upstream_stream_error" } });
    } else {
      const outcome = outcomeFor(event.outcome);
      if (!outcome) return;
      yield finalChunk(chunk, request, outcome);
      yield DONE_FRAME;
    }
  }
}

/**
 * Registro de quem pegou carona num stream. As contas da chamada são de quem a abriu.
 * O ouvinte cobre o cliente que desiste antes de o gerador de quadros começar a rodar.
 */
function followStream(context: StreamContext, live: LiveStream): (shared: Outcome | undefined) => Outcome | undefined {
  const { deps, trace, apiKey, request, prepared, disconnect, started } = context;
  const ttftMs = Math.max(0, performance.now() - started);
  let recorded = false;
  const settle = (shared: Outcome | undefined, cause?: Error): Outcome | undefined => {
    if (recorded) return undefined;
    recorded = true;
    if (shared) {
      const outcome = followerOutcome(shared, prepared, started);
      recordSuccess(deps, trace, apiKey, request, prepared.messages, outcome);
      return outcome;
    }
    recordFollowerFailure(deps, prepared.redactions, started);
    const stream = live.interruption(cause ? "upstream_stream_error" : "client_closed", 0);
    trace.interrupt({ ...stream, cache: "coalesced", ttftMs, redactions: prepared.redactions }, cause ?? CLIENT_GONE);
    return undefined;
  };
  if (disconnect.aborted) settle(undefined);
  else disconnect.addEventListener("abort", () => settle(undefined), { once: true });
  return (shared) => settle(shared, new Error("Stream interrompido pelo provedor."));
}

const CLIENT_GONE = new Error("stream cancelado pelo cliente");

interface LiveContext extends StreamContext {
  reservation: Reservation;
  routed: StreamRoute;
  /** Abortado quando o último cliente desiste. */
  signal: AbortSignal;
  ttftMs: number;
}

/**
 * Um stream já comprometido com um provedor: transmite os pedaços a quem estiver ouvindo e acerta as contas no fim.
 * Roda por conta própria, sem depender do ritmo de nenhum cliente. A memória é limitada por `max_tokens`.
 */
class LiveStream {
  readonly events = new Broadcast<LiveEvent>();
  readonly provider: string;
  readonly modelId: string;
  /** Texto bruto do provedor, base da estimativa de custo de um stream interrompido. */
  private raw = "";
  /** Chamadas como o modelo escreveu, com os argumentos juntados dos fragmentos. */
  private readonly toolCalls: ToolCall[] = [];
  private redactions: number;
  private readonly redactionTypes: RedactionCounts;

  constructor(private readonly context: LiveContext) {
    this.provider = context.routed.provider;
    this.modelId = context.routed.model.id;
    this.redactions = context.prepared.redactions;
    this.redactionTypes = { ...context.prepared.redactionTypes };
  }

  /** Nunca rejeita: uma falha vira o evento `error` para os clientes. */
  async run(): Promise<void> {
    // No modo block a resposta só pode ser liberada inteira, então o texto é retido até o fim.
    const redactor = this.context.deps.guardrails.mode === "redact" ? new StreamRedactor() : null;
    try {
      const outcome = await this.relay(redactor);
      this.events.publish({ type: "end", outcome });
    } catch (error) {
      // O que estava retido pelo redator já foi gerado: sai, redigido, antes do aviso de erro.
      const tail = redactor?.flush();
      if (tail) this.events.publish({ type: "delta", delta: { content: tail } });
      const message = error instanceof ProviderError ? error.message : "Falha no stream.";
      await this.settleInterrupted(error).catch((failed: unknown) => this.context.deps.onObservationError?.(failed));
      this.events.publish({ type: "error", message });
    } finally {
      this.events.close();
    }
  }

  /**
   * Stream interrompido, pelo provedor ou pelos clientes. O provedor cobra o que já gerou,
   * então a reserva é ajustada para o uso informado, ou uma estimativa do parcial, em vez de ser devolvida inteira.
   */
  private async settleInterrupted(cause: unknown): Promise<void> {
    const { deps, prepared, reservation, routed, trace, disconnect, started } = this.context;
    // Quem abriu a chamada pode ter saído antes de o provedor falhar para os outros clientes.
    const reason = disconnect.aborted ? "client_closed" : "upstream_stream_error";
    let partialNano = 0;
    try {
      await routed.events.return(undefined);
      const { promptTokens, completionTokens } = (cause instanceof ProviderError && cause.usage) || {
        promptTokens: estimatePromptTokens(prepared.messages, prepared.route.options.tools),
        completionTokens: this.partialTokens(),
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
      trace.interrupt(this.interruption(reason, partialNano), cause);
    }
  }

  /** O que a telemetria registra de um cliente que não recebeu a resposta inteira. */
  interruption(reason: InterruptedStream["reason"], costNano: number): InterruptedStream {
    const { routed, ttftMs } = this.context;
    return {
      provider: routed.provider,
      servedModel: routed.model.id,
      cache: "miss",
      fellback: routed.fellback,
      attempts: routed.attempts,
      costNano,
      ttftMs,
      redactions: this.redactions,
      reason,
    };
  }

  /** Zero quando nada foi gerado, porque aí o provedor não cobra saída. */
  private partialTokens(): number {
    return Math.ceil(outputChars(this.raw, this.toolCalls) / 4);
  }

  /** Junta o pedaço à chamada e devolve o delta no formato da OpenAI. */
  private collectTool(event: Extract<StreamEvent, { type: "tool_start" | "tool_arguments" }>): Record<string, unknown> {
    if (event.type === "tool_start") {
      const { index, id, name, state } = event;
      this.toolCalls[index] = { id, name, arguments: "", ...(state ? { state } : {}) };
      return { tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] };
    }
    const call = this.toolCalls[event.index];
    if (call) call.arguments += event.text;
    return { tool_calls: [{ index: event.index, function: { arguments: event.text } }] };
  }

  /** Lê o provedor até o fim, transmite o que o cliente pode ver e devolve o pedido já contabilizado. */
  private async relay(redactor: StreamRedactor | null): Promise<Outcome> {
    const { deps, trace, apiKey, request, prepared, reservation, routed, signal, disconnect, started } = this.context;
    const { model } = routed;
    const { mode } = deps.guardrails;
    const publish = (delta: Record<string, unknown>) => this.events.publish({ type: "delta", delta });
    let content = "";
    let done: Extract<StreamEvent, { type: "done" }> | undefined;

    for await (const event of routed.events) {
      if (signal.aborted) throw CLIENT_GONE;
      if (event.type === "done") {
        done = event;
        continue;
      }
      if (event.type !== "delta") {
        // Um dado pessoal pode estar partido entre fragmentos, e só dá para trocá-lo com o JSON inteiro.
        const delta = this.collectTool(event);
        if (mode === "off") publish(delta);
        continue;
      }
      this.raw += event.text;
      const visible = mode === "block" ? "" : redactor ? redactor.push(event.text) : event.text;
      if (visible) {
        content += visible;
        publish({ content: visible });
      }
    }

    const tools = visibleToolCalls(deps.guardrails, this.toolCalls, done?.finishReason ?? "stop");
    this.redactions += tools.redactions;
    addCounts(this.redactionTypes, tools.byType);

    let tail = "";
    if (mode === "block") {
      const output = deps.guardrails.inspectOutput(this.raw);
      this.redactions += output.redactions;
      addCounts(this.redactionTypes, output.byType);
      tail = tools.withheld ? WITHHELD : output.content;
    } else if (redactor) {
      tail = redactor.flush();
      this.redactions += redactor.redactions;
      addCounts(this.redactionTypes, redactor.byType);
    }
    if (tail) {
      content += tail;
      publish({ content: tail });
    }
    // O estado das chamadas precisa estar guardado antes de o cliente poder responder à chamada.
    await deps.callState.remember(apiKey.id, tools.toolCalls);
    if (mode !== "off") for (const delta of toolCallDeltas(tools.toolCalls)) publish(delta);

    const result: CompletionResult = {
      content,
      toolCalls: tools.toolCalls.length > 0 ? tools.toolCalls : undefined,
      finishReason: tools.finishReason,
      promptTokens: done?.promptTokens ?? estimatePromptTokens(prepared.messages, prepared.route.options.tools),
      completionTokens: done?.completionTokens ?? this.partialTokens(),
      provider: routed.provider,
      upstreamModel: done?.upstreamModel ?? model.upstreamModel,
    };
    const actualNano =
      modelCostNano(model, result.promptTokens, result.completionTokens) + failedCostNano(routed.attempts);
    await deps.budget.adjust(reservation, nanoToUsd(actualNano));
    if (prepared.cacheEnabled && isCacheable(result, routed.fellback)) {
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
      ignored: ignoredParameters(prepared.route, model.id),
      redactions: this.redactions,
      redactionTypes: this.redactionTypes,
      latencyMs: Math.max(0, performance.now() - started),
      ttftMs: this.context.ttftMs,
      // Quem abriu a chamada pode ter desistido e deixado outros clientes nela.
      interrupted: disconnect.aborted,
    };
    recordSuccess(deps, trace, apiKey, request, prepared.messages, outcome);
    if (outcome.interrupted) trace.interrupt(this.interruption("client_closed", actualNano), CLIENT_GONE);
    return outcome;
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

function openAIToolCall({ id, name, arguments: args }: ToolCall): Record<string, unknown> {
  return { id, type: "function", function: { name, arguments: args } };
}

/** content é null quando só há chamadas, como na OpenAI. */
function assistantMessage({ content, toolCalls }: CompletionResult): Record<string, unknown> {
  if (!toolCalls) return { role: "assistant", content };
  return { role: "assistant", content: content || null, tool_calls: toolCalls.map(openAIToolCall) };
}

/** Chamadas já completas, um pedaço para cada. */
function toolCallDeltas(calls: ToolCall[] = []): Array<Record<string, unknown>> {
  return calls.map((call, index) => ({ tool_calls: [{ index, ...openAIToolCall(call) }] }));
}

function baseHeaders(provider: string, cache: CacheKind, rpm: RateInfo, ignored: string[]): Record<string, string> {
  return {
    "x-gateway-provider": provider,
    "x-gateway-cache": cache,
    "x-ratelimit-limit-requests": String(rpm.limit),
    "x-ratelimit-remaining-requests": String(rpm.remaining),
    ...(ignored.length > 0 && { "x-gateway-ignored-parameters": ignored.join(", ") }),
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
    ...(outcome.ignored.length > 0 && { ignored_parameters: outcome.ignored }),
    cost_usd: nanoToUsd(outcome.costNano),
    cost_saved_usd: nanoToUsd(outcome.savedNano),
    latency_ms: outcome.latencyMs,
    ...(outcome.ttftMs === undefined ? {} : { ttft_ms: outcome.ttftMs }),
    redactions: outcome.redactions,
    redactions_by_type: outcome.redactionTypes,
  };
}

/** O texto da resposta, ou a mensagem inteira em JSON quando há chamadas. */
function observedOutput(result: CompletionResult): string {
  return result.toolCalls ? JSON.stringify(assistantMessage(result)) : result.content;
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
    output: sendContent ? observedOutput(outcome.result) : undefined,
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
