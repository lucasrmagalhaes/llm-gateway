import { getModel } from "../catalog.js";
import { GatewayError, ProviderError } from "../errors.js";
import type { Attempt, CatalogModel, ChatMessage, CompletionResult, Provider } from "../types.js";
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
  modelId: string,
  fallbackHeader: string | undefined,
  options: { allowMockFallback?: boolean } = {},
): { requested: CatalogModel; chain: CatalogModel[] } {
  const allowMockFallback = options.allowMockFallback ?? true;
  const requested = getModel(modelId);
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
    const model = getModel(id);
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

export async function completeWithFallback(options: {
  requested: CatalogModel;
  chain: CatalogModel[];
  messages: ChatMessage[];
  temperature: number;
  maxTokens: number;
  providers: Map<string, Provider>;
  breakers: BreakerRegistry;
  timeoutMs: number;
}): Promise<RouteSuccess> {
  const attempts: Attempt[] = [];
  let lastError: ProviderError | undefined;

  for (const model of options.chain) {
    const provider = options.providers.get(model.provider);
    if (!provider?.isConfigured()) {
      attempts.push({
        provider: model.provider,
        modelId: model.id,
        outcome: "skipped_unconfigured",
        latencyMs: 0,
      });
      continue;
    }

    const breaker = options.breakers.get(model.provider);
    if (!breaker.canRequest()) {
      attempts.push({
        provider: model.provider,
        modelId: model.id,
        outcome: "skipped_circuit_open",
        latencyMs: 0,
      });
      continue;
    }

    const started = performance.now();
    try {
      const result = await provider.complete({
        model: model.upstreamModel,
        messages: options.messages,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        timeoutMs: options.timeoutMs,
      });
      const latencyMs = performance.now() - started;
      breaker.recordSuccess();
      attempts.push({ provider: model.provider, modelId: model.id, outcome: "ok", latencyMs });
      return { result, model, attempts, fellback: isFallback(options.requested, model, attempts) };
    } catch (error) {
      const latencyMs = performance.now() - started;
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError(error instanceof Error ? error.message : "Falha de provedor.", {
              retryable: true,
              tripCircuit: true,
              statusCode: 502,
              provider: model.provider,
            });
      if (providerError.tripCircuit) breaker.recordFailure();
      else breaker.recordInconclusive();
      attempts.push({
        provider: model.provider,
        modelId: model.id,
        outcome: "error",
        latencyMs,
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
