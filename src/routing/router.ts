import type { Catalog } from "../catalog.js";
import { GatewayError, ProviderError } from "../errors.js";
import type {
  Attempt,
  CatalogModel,
  ChatMessage,
  CompletionResult,
  GenerationOptions,
  Provider,
  ProviderCall,
  RequestedOptions,
  StreamEvent,
} from "../types.js";
import { costNano } from "../util/money.js";
import type { BreakerRegistry } from "./circuit-breaker.js";

export interface RouteSuccess {
  result: CompletionResult;
  model: CatalogModel;
  attempts: Attempt[];
  fellback: boolean;
}

/**
 * Monta a cadeia de modelos a tentar, na ordem.
 * Com allowMockFallback false, o mock só é usado quando o cliente pede um modelo mock pelo nome.
 * Ele não entra como reserva de um modelo real, para uma queda geral não virar HTTP 200 com eco do prompt.
 */
export function resolveChain(
  catalog: Catalog,
  modelId: string,
  fallbackHeader: string | undefined,
  options: { allowMockFallback?: boolean } = {},
): { requested: CatalogModel; chain: CatalogModel[] } {
  const allowMockFallback = options.allowMockFallback ?? true;
  const requested = catalog.get(modelId);
  if (!requested) {
    throw new GatewayError(
      400,
      `Modelo desconhecido: ${modelId}. Consulte GET /v1/models.`,
      "invalid_request_error",
      "unknown_model",
    );
  }

  const header = fallbackHeader?.trim().toLowerCase();
  if (header === "off" || header === "false") {
    if (requested.provider === "virtual") {
      throw new GatewayError(
        400,
        "O modelo auto precisa de fallback. Remova o cabecalho x-gateway-fallback: off.",
        "invalid_request_error",
        "fallback_required",
      );
    }
    return { requested, chain: [requested] };
  }

  const ids: string[] = [];
  if (requested.provider === "virtual") {
    ids.push(...requested.fallbacks);
  } else {
    ids.push(requested.id, ...requested.fallbacks);
  }
  if (header && header !== "on" && header !== "true") {
    for (const piece of header.split(",")) {
      const id = piece.trim();
      if (id) ids.push(id);
    }
  }

  const chain: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    const model = catalog.get(id);
    if (!model || model.provider === "virtual") continue;
    if (model.provider === "mock" && requested.provider !== "mock" && !allowMockFallback) continue;
    seen.add(id);
    chain.push(model);
  }
  return { requested, chain };
}

/**
 * Um pedido conta como fallback quando a resposta não veio de onde o cliente pediu.
 * Para um modelo concreto, é qualquer outro modelo. Para o modelo auto, pular provedor sem chave
 * é o funcionamento normal: só conta quando um candidato anterior falhou ou estava com o circuito aberto.
 */
function isFallback(requested: CatalogModel, served: CatalogModel, attempts: Attempt[]): boolean {
  if (requested.provider !== "virtual") return served.id !== requested.id;
  return attempts.some((attempt) => attempt.outcome === "error" || attempt.outcome === "skipped_circuit_open");
}

/** Motivos para pular um modelo sem chamar o provedor. */
export type SkippedOutcome = Extract<Attempt["outcome"], `skipped_${string}`>;

/**
 * Quem acompanha as tentativas, como a telemetria. O roteador só avisa o que aconteceu, sem saber
 * de spans nem de métricas.
 */
export interface AttemptObserver {
  /** Modelo pulado sem chamada ao provedor. */
  skipped(model: CatalogModel, outcome: SkippedOutcome): void;
  /** Chamada prestes a sair. Cada acompanhamento devolvido recebe exatamente um `end`. */
  start(attempt: { model: CatalogModel; provider: Provider; call: ProviderCall; stream: boolean }): AttemptTracker;
}

export interface AttemptTracker {
  /** Resposta inteira, no caminho sem streaming. */
  completed(result: CompletionResult): void;
  /** Cada evento do stream, na ordem em que chegou. O primeiro marca o tempo até o primeiro pedaço. */
  streamed(event: StreamEvent): void;
  /** Fim da tentativa. Com erro, ela falhou ou foi cancelada. No streaming, vem no fim do stream. */
  end(error?: unknown): void;
}

/** Custo das tentativas que falharam depois de gastar tokens. O provedor cobra por elas. */
export function failedCostNano(attempts: Attempt[] = []): number {
  return attempts.reduce((sum, attempt) => sum + (attempt.costNano ?? 0), 0);
}

export interface RouteOptions {
  requested: CatalogModel;
  chain: CatalogModel[];
  messages: ChatMessage[];
  temperature: number;
  maxTokens: number;
  /** Parâmetros opcionais, na forma que vai para o adaptador. */
  options: GenerationOptions;
  /** O que o cliente pediu de forma explícita. Um modelo que não aceita algum destes não é usado. */
  requestedOptions: RequestedOptions;
  providers: Map<string, Provider>;
  breakers: BreakerRegistry;
  timeoutMs: number;
  observer?: AttemptObserver;
  /** Cada tentativa que falhou no provedor, inclusive no meio do stream. É por aqui que o detalhe chega ao log. */
  onProviderError?: (error: ProviderError, model: CatalogModel) => void;
  /** Erro lançado pelo observador. Ele é engolido para não mudar o roteamento e chega aqui. */
  onObserverError?: (error: unknown) => void;
}

/** Limite de saída que vai ao provedor: o do pedido, ou o piso do modelo se for maior. */
export function effectiveMaxTokens(model: CatalogModel, requested: number): number {
  return Math.max(requested, model.minOutputTokens ?? 0);
}

/**
 * Modelos da cadeia que podem atender: os com chave, sem contar o mock, que esconderia a recusa com um eco. Ele só
 * conta quando é o único. Sem nenhum, vale a cadeia inteira.
 */
function ableToServe({ chain, providers }: RouteOptions): CatalogModel[] {
  const configured = chain.filter((model) => providers.get(model.provider)?.isConfigured());
  const real = configured.filter((model) => model.provider !== "mock");
  return [real, configured, chain].find((models) => models.length > 0) ?? [];
}

/**
 * Recusa o pedido quando o modelo pedido não aceita algum parâmetro. Com o modelo auto, ou com um modelo sem
 * chave, também quando nenhum dos que podem atender aceita: sem isso a resposta seria um 503, que manda o cliente
 * tentar de novo um pedido que nunca vai passar. Os modelos de reserva que não aceitam são pulados depois, em
 * runChain.
 */
export function assertSupported(options: RouteOptions): void {
  const { requested, providers } = options;
  const rejects = (model: CatalogModel) => providers.get(model.provider)?.unsupported(model, options.requestedOptions);
  const own = requested.provider === "virtual" ? undefined : rejects(requested);
  if (!own && providers.get(requested.provider)?.isConfigured()) return;
  const rejected = own ? [own] : ableToServe(options).map(rejects);
  const [param] = rejected;
  if (!param || !rejected.every(Boolean)) return;
  throw new GatewayError(
    400,
    own || requested.provider === "virtual"
      ? `O modelo ${requested.id} nao aceita o parametro ${param} neste pedido.`
      : `O modelo ${requested.id} esta sem chave neste gateway, e nenhuma reserva aceita o parametro ${param} neste pedido.`,
    "invalid_request_error",
    "unsupported_parameter",
  );
}

/** Parâmetros do pedido que o modelo que atendeu não usou. */
export function ignoredParameters(options: RouteOptions, servedModel: string): string[] {
  const model = options.chain.find(({ id }) => id === servedModel);
  return (model && options.providers.get(model.provider)?.ignored(model, options.requestedOptions)) ?? [];
}

function asProviderError(error: unknown, provider: string): ProviderError {
  if (error instanceof ProviderError) return error;
  return new ProviderError(`Falha inesperada no provedor ${provider}.`, {
    detail: error instanceof Error ? error.message : String(error),
    retryable: true,
    tripCircuit: true,
    statusCode: 502,
    provider,
    errorType: error instanceof Error ? error.name : "_OTHER",
  });
}

/**
 * O observador (a telemetria) não decide nada no roteamento. As chamadas a ele acontecem dentro do
 * try que decide fallback e disjuntor, então uma exceção dele contaria como falha do provedor. Aqui
 * cada chamada é isolada: o erro vai para `onError` e a tentativa segue como se ele não existisse.
 */
function guardObserver(
  observer: AttemptObserver | undefined,
  onError: (error: unknown) => void = () => undefined,
): AttemptObserver | undefined {
  if (!observer) return undefined;
  const safely = <T>(work: () => T): T | undefined => {
    try {
      return work();
    } catch (error) {
      onError(error);
      return undefined;
    }
  };
  return {
    skipped: (model, outcome) => {
      safely(() => observer.skipped(model, outcome));
    },
    start: (attempt) => {
      const tracker = safely(() => observer.start(attempt));
      return {
        completed: (result) => {
          safely(() => tracker?.completed(result));
        },
        streamed: (event) => {
          safely(() => tracker?.streamed(event));
        },
        end: (error) => {
          safely(() => tracker?.end(error));
        },
      };
    },
  };
}

function clientClosed(attempts: Attempt[]): GatewayError {
  const closed = new GatewayError(499, "O cliente fechou a conexao.", "api_error", "client_closed");
  closed.attempts = attempts;
  return closed;
}

/**
 * Percorre a cadeia até um provedor atender. `attempt` faz a chamada e decide o que é "atender":
 * a resposta inteira no caminho comum, ou o primeiro pedaço no streaming.
 */
async function runChain<T>(
  options: RouteOptions,
  attempt: (provider: Provider, call: ProviderCall, tracker: AttemptTracker | undefined) => Promise<T>,
  mode: { stream: boolean; signal?: AbortSignal },
): Promise<{
  value: T;
  model: CatalogModel;
  attempts: Attempt[];
  fellback: boolean;
  tracker: AttemptTracker | undefined;
}> {
  const attempts: Attempt[] = [];
  let lastError: ProviderError | undefined;
  const observer = guardObserver(options.observer, options.onObserverError);

  for (const model of options.chain) {
    const provider = options.providers.get(model.provider);
    if (!provider?.isConfigured()) {
      attempts.push({ provider: model.provider, modelId: model.id, outcome: "skipped_unconfigured", latencyMs: 0 });
      observer?.skipped(model, "skipped_unconfigured");
      continue;
    }

    if (provider.unsupported(model, options.requestedOptions)) {
      attempts.push({ provider: model.provider, modelId: model.id, outcome: "skipped_unsupported", latencyMs: 0 });
      observer?.skipped(model, "skipped_unsupported");
      continue;
    }

    const breaker = options.breakers.get(model.provider);
    if (!breaker.canRequest()) {
      attempts.push({ provider: model.provider, modelId: model.id, outcome: "skipped_circuit_open", latencyMs: 0 });
      observer?.skipped(model, "skipped_circuit_open");
      continue;
    }

    const ignored = provider.ignored(model, options.requestedOptions);
    const call: ProviderCall = {
      ...options.options,
      ...(ignored.includes("top_p") && { topP: undefined }),
      ...(ignored.includes("seed") && { seed: undefined }),
      model: model.upstreamModel,
      messages: options.messages,
      temperature: model.acceptsTemperature === false ? undefined : options.temperature,
      maxTokens: effectiveMaxTokens(model, options.maxTokens),
      timeoutMs: options.timeoutMs,
      upstreamParams: model.upstreamParams,
    };
    const tracker = observer?.start({ model, provider, call, stream: mode.stream });
    const started = performance.now();
    try {
      const value = await attempt(provider, call, tracker);
      breaker.recordSuccess();
      attempts.push({
        provider: model.provider,
        modelId: model.id,
        outcome: "ok",
        latencyMs: performance.now() - started,
      });
      return { value, model, attempts, fellback: isFallback(options.requested, model, attempts), tracker };
    } catch (error) {
      if (mode.signal?.aborted) {
        // Quem desistiu foi o cliente. Não é falha do provedor nem motivo para tentar o próximo.
        breaker.recordInconclusive();
        const closed = clientClosed(attempts);
        tracker?.end(closed);
        throw closed;
      }
      const providerError = asProviderError(error, model.provider);
      options.onProviderError?.(providerError, model);
      if (providerError.tripCircuit) breaker.recordFailure();
      else breaker.recordInconclusive();
      const { usage } = providerError;
      attempts.push({
        provider: model.provider,
        modelId: model.id,
        outcome: "error",
        latencyMs: performance.now() - started,
        message: providerError.message,
        ...(usage && {
          costNano: costNano(model.inputPerMillion, model.outputPerMillion, usage.promptTokens, usage.completionTokens),
        }),
      });
      tracker?.end(providerError);
      lastError = providerError;
      if (!providerError.retryable) break;
    }
  }

  if (lastError && !lastError.retryable) {
    // O provedor recusou o pedido em si (400 ou 422). Tentar outro provedor repetiria o erro do cliente.
    const error = new GatewayError(
      400,
      `O provedor ${lastError.provider} recusou o pedido (HTTP ${lastError.statusCode}).`,
      "invalid_request_error",
      "upstream_rejected",
    );
    error.attempts = attempts;
    throw error;
  }
  const detail = lastError ? ` Ultimo erro: ${lastError.message}` : " Nenhum provedor configurado estava disponivel.";
  const error = new GatewayError(
    503,
    `Nenhum provedor atendeu o pedido.${detail}`,
    "api_error",
    "providers_unavailable",
  );
  error.attempts = attempts;
  throw error;
}

export async function completeWithFallback(options: RouteOptions): Promise<RouteSuccess> {
  const routed = await runChain(
    options,
    async (provider, call, tracker) => {
      const result = await provider.complete(call);
      tracker?.completed(result);
      tracker?.end();
      return result;
    },
    { stream: false },
  );
  return { result: routed.value, model: routed.model, attempts: routed.attempts, fellback: routed.fellback };
}

export interface StreamRoute {
  model: CatalogModel;
  provider: string;
  attempts: Attempt[];
  fellback: boolean;
  /** Deltas do provedor escolhido, terminando num evento done. */
  events: AsyncGenerator<StreamEvent>;
}

/**
 * Versão em streaming do fallback. A troca de provedor só é possível antes do primeiro pedaço:
 * depois que o cliente começou a receber texto, uma falha encerra o stream com erro.
 * Por isso a função espera o primeiro evento de cada provedor antes de se comprometer com ele.
 */
export async function streamWithFallback(options: RouteOptions & { signal: AbortSignal }): Promise<StreamRoute> {
  const routed = await runChain(
    options,
    async (provider, call, tracker) => {
      const iterator = provider.stream({ ...call, signal: options.signal })[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (!first.done) tracker?.streamed(first.value);
      return { iterator, first };
    },
    { stream: true, signal: options.signal },
  );
  const { iterator, first } = routed.value;
  const breaker = options.breakers.get(routed.model.provider);

  // A tentativa vencedora termina com o stream, e não no primeiro pedaço.
  let ended = false;
  const endAttempt = (error?: unknown) => {
    if (ended) return;
    ended = true;
    routed.tracker?.end(error);
  };
  let started = false;
  if (routed.tracker) {
    // Se o cliente desistir antes de alguém ler o stream, o corpo do gerador nunca roda.
    const onAbort = () => {
      if (!started) endAttempt(clientClosed(routed.attempts));
    };
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  async function* events(): AsyncGenerator<StreamEvent> {
    started = true;
    let finished = false;
    let failure: ProviderError | undefined;
    try {
      if (!first.done) yield first.value;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        routed.tracker?.streamed(next.value);
        yield next.value;
      }
      finished = true;
    } catch (error) {
      failure = asProviderError(error, routed.model.provider);
      // Cliente que desconecta não é falha do provedor e não conta para o disjuntor.
      if (!options.signal.aborted) {
        options.onProviderError?.(failure, routed.model);
        if (failure.tripCircuit) breaker.recordFailure();
      }
      throw failure;
    } finally {
      try {
        await iterator.return?.();
      } finally {
        // A tentativa termina mesmo se o fechamento do stream do provedor falhar.
        // Sem fim nem falha do provedor, quem parou foi o cliente.
        if (finished) endAttempt();
        else if (failure === undefined || options.signal.aborted) endAttempt(clientClosed(routed.attempts));
        else endAttempt(failure);
      }
    }
  }

  return {
    model: routed.model,
    provider: routed.model.provider,
    attempts: routed.attempts,
    fellback: routed.fellback,
    events: events(),
  };
}
