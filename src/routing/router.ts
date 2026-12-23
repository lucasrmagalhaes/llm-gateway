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
}

/**
 * Recusa o pedido quando o modelo pedido não aceita algum parâmetro. Com o modelo auto, só quando
 * nenhum da cadeia aceita. Os modelos de reserva que não aceitam são pulados depois, em runChain.
 */
export function assertSupported(options: RouteOptions): void {
  const candidates = options.requested.provider === "virtual" ? options.chain : [options.requested];
  const rejected = candidates.map((model) =>
    options.providers.get(model.provider)?.unsupported(model, options.requestedOptions),
  );
  const [param] = rejected;
  if (!param || !rejected.every(Boolean)) return;
  throw new GatewayError(
    400,
    `O modelo ${options.requested.id} nao aceita o parametro ${param} neste pedido.`,
    "invalid_request_error",
    "unsupported_parameter",
  );
}

function asProviderError(error: unknown, provider: string): ProviderError {
  if (error instanceof ProviderError) return error;
  return new ProviderError(error instanceof Error ? error.message : "Falha de provedor.", {
    retryable: true,
    tripCircuit: true,
    statusCode: 502,
    provider,
  });
}

/**
 * Percorre a cadeia até um provedor atender. `attempt` faz a chamada e decide o que é "atender":
 * a resposta inteira no caminho comum, ou o primeiro pedaço no streaming.
 */
async function runChain<T>(
  options: RouteOptions,
  attempt: (provider: Provider, call: ProviderCall, model: CatalogModel) => Promise<T>,
  signal?: AbortSignal,
): Promise<{ value: T; model: CatalogModel; attempts: Attempt[]; fellback: boolean }> {
  const attempts: Attempt[] = [];
  let lastError: ProviderError | undefined;

  for (const model of options.chain) {
    const provider = options.providers.get(model.provider);
    if (!provider?.isConfigured()) {
      attempts.push({ provider: model.provider, modelId: model.id, outcome: "skipped_unconfigured", latencyMs: 0 });
      continue;
    }

    if (provider.unsupported(model, options.requestedOptions)) {
      attempts.push({ provider: model.provider, modelId: model.id, outcome: "skipped_unsupported", latencyMs: 0 });
      continue;
    }

    const breaker = options.breakers.get(model.provider);
    if (!breaker.canRequest()) {
      attempts.push({ provider: model.provider, modelId: model.id, outcome: "skipped_circuit_open", latencyMs: 0 });
      continue;
    }

    const started = performance.now();
    try {
      const value = await attempt(
        provider,
        {
          ...options.options,
          model: model.upstreamModel,
          messages: options.messages,
          temperature: model.acceptsTemperature === false ? undefined : options.temperature,
          maxTokens: options.maxTokens,
          timeoutMs: options.timeoutMs,
          upstreamParams: model.upstreamParams,
        },
        model,
      );
      breaker.recordSuccess();
      attempts.push({
        provider: model.provider,
        modelId: model.id,
        outcome: "ok",
        latencyMs: performance.now() - started,
      });
      return { value, model, attempts, fellback: isFallback(options.requested, model, attempts) };
    } catch (error) {
      if (signal?.aborted) {
        // Quem desistiu foi o cliente. Não é falha do provedor nem motivo para tentar o próximo.
        breaker.recordInconclusive();
        const closed = new GatewayError(499, "O cliente fechou a conexao.", "api_error", "client_closed");
        closed.attempts = attempts;
        throw closed;
      }
      const providerError = asProviderError(error, model.provider);
      if (providerError.tripCircuit) breaker.recordFailure();
      else breaker.recordInconclusive();
      attempts.push({
        provider: model.provider,
        modelId: model.id,
        outcome: "error",
        latencyMs: performance.now() - started,
        message: providerError.message,
      });
      lastError = providerError;
      if (!providerError.retryable) break;
    }
  }

  if (lastError && !lastError.retryable) {
    // O provedor recusou o pedido em si (400 ou 422). Tentar outro provedor repetiria o erro do cliente.
    const error = new GatewayError(
      400,
      `O provedor ${lastError.provider} recusou o pedido: ${lastError.message}`,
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
  const routed = await runChain(options, (provider, call) => provider.complete(call));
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
    async (provider, call) => {
      const iterator = provider.stream({ ...call, signal: options.signal })[Symbol.asyncIterator]();
      return { iterator, first: await iterator.next() };
    },
    options.signal,
  );
  const { iterator, first } = routed.value;
  const breaker = options.breakers.get(routed.model.provider);

  async function* events(): AsyncGenerator<StreamEvent> {
    try {
      if (!first.done) yield first.value;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
    } catch (error) {
      // Cliente que desconecta não é falha do provedor e não conta para o disjuntor.
      if (!options.signal.aborted && asProviderError(error, routed.model.provider).tripCircuit) breaker.recordFailure();
      throw error;
    } finally {
      await iterator.return?.();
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
