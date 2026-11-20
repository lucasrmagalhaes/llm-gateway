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

export function resolveChain(modelId: string, fallbackHeader: string | undefined): CatalogModel[] {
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
    return [requested];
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
    seen.add(id);
    chain.push(model);
  }
  if (chain.length === 0) {
    throw new GatewayError(400, "A cadeia de fallback ficou vazia.", "invalid_request_error", "empty_fallback");
  }
  return chain;
}

export async function completeWithFallback(options: {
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

  for (let index = 0; index < options.chain.length; index += 1) {
    const model = options.chain[index];
    if (!model) continue;
    const provider = options.providers.get(model.provider);
    if (!provider || !provider.isConfigured()) {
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
      return { result, model, attempts, fellback: index > 0 };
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

  const detail = lastError ? ` Ultimo erro: ${lastError.message}` : " Nenhum provedor configurado estava disponivel.";
  const error = new GatewayError(503, `Nenhum provedor atendeu o pedido.${detail}`, "api_error", "providers_unavailable");
  error.attempts = attempts;
  throw error;
}
