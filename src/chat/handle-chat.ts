import { randomUUID } from "node:crypto";
import type { ResponseCache } from "../cache/cache.js";
import type { AppConfig } from "../config.js";
import { GatewayError } from "../errors.js";
import type { Guardrails } from "../guardrails/guardrails.js";
import type { Metrics } from "../metrics/metrics.js";
import { buildLangfuseBatch, sendLangfuse } from "../observability/langfuse.js";
import { withSpan } from "../observability/otel.js";
import type { FetchImpl } from "../providers/http.js";
import type { BudgetService } from "../quota/budget.js";
import type { BreakerRegistry, Clock } from "../routing/circuit-breaker.js";
import { completeWithFallback, resolveChain } from "../routing/router.js";
import type { ApiKey, Attempt, CacheKind, CatalogModel, ChatMessage, CompletionResult, Provider } from "../types.js";
import { costNano, nanoToUsd } from "../util/money.js";
import { estimatePromptTokens } from "../util/tokens.js";

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
}

export interface ChatResult {
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

export interface ChatDeps {
  config: AppConfig;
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

/** Reserva pelo modelo mais caro da cadeia, porque ainda não se sabe qual vai atender. */
function estimateUsd(chain: CatalogModel[], messages: ChatMessage[], maxTokens: number): number {
  const promptTokens = estimatePromptTokens(messages);
  return Math.max(
    ...chain.map((model) => (promptTokens * model.inputPerMillion + maxTokens * model.outputPerMillion) / 1_000_000),
  );
}

function savedNano(stored: {
  inputPerMillion: number;
  outputPerMillion: number;
  promptTokens: number;
  completionTokens: number;
}): number {
  return costNano(stored.inputPerMillion, stored.outputPerMillion, stored.promptTokens, stored.completionTokens);
}

export async function handleChat(
  deps: ChatDeps,
  apiKey: ApiKey,
  request: ChatRequest,
  headers: { fallback?: string; cache?: string },
): Promise<ChatResult> {
  return withSpan(
    "chat.completion",
    {
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": request.model,
    },
    async (span) => {
      const started = performance.now();
      let redactions = 0;
      let rpm = { limit: apiKey.rpm, remaining: apiKey.rpm };
      try {
        if (request.stream) {
          throw new GatewayError(
            400,
            "Streaming ainda nao esta habilitado neste gateway.",
            "invalid_request_error",
            "stream_unsupported",
          );
        }
        rpm = await deps.budget.assertRpm(apiKey);
        const inspected = deps.guardrails.inspectInput(request.messages);
        redactions = inspected.redactions;
        const messages = inspected.messages;
        const temperature = request.temperature ?? 0;
        const maxTokens = request.maxTokens ?? deps.config.defaultMaxTokens;
        const flags = cacheFlags(headers.cache, deps.config);
        const { requested, chain } = resolveChain(request.model, headers.fallback, {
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

        const lookup = {
          tenantId: apiKey.id,
          modelId: requested.id,
          temperature,
          maxTokens,
          messages,
          allowExact: flags.allowExact,
          allowSemantic: flags.allowSemantic,
        };

        if (flags.allowExact || flags.allowSemantic) {
          const hit = await deps.cache.lookup(lookup);
          if (hit) {
            const saved = savedNano(hit.stored);
            const latencyMs = Math.max(0, performance.now() - started);
            deps.metrics.record({
              ok: true,
              latencyMs,
              provider: hit.stored.provider,
              cache: hit.kind,
              costNano: 0,
              savedNano: saved,
              fellback: false,
              redactions,
              attempts: [],
            });
            span.setAttribute("gateway.cache", hit.kind);
            span.setAttribute("gen_ai.system", hit.stored.provider);
            span.setAttribute("gen_ai.usage.input_tokens", hit.stored.promptTokens);
            span.setAttribute("gen_ai.usage.output_tokens", hit.stored.completionTokens);
            span.setAttribute("gateway.cost_saved_usd", nanoToUsd(saved));
            const body = formatCompletion({
              requestedModel: request.model,
              servedModel: hit.stored.modelId,
              result: hit.stored,
              cache: hit.kind,
              costUsd: 0,
              savedUsd: nanoToUsd(saved),
              latencyMs,
              fellback: false,
              attempts: [],
              score: hit.score,
              redactions,
            });
            void publishLangfuse(deps, apiKey, request, messages, body, hit.stored.provider, hit.kind, latencyMs, 0);
            return { body, headers: responseHeaders(body, rpm) };
          }
        }

        const reservation = await deps.budget.reserve(apiKey, estimateUsd(chain, messages, maxTokens));
        try {
          const routed = await completeWithFallback({
            requested,
            chain,
            messages,
            temperature,
            maxTokens,
            providers: deps.providers,
            breakers: deps.breakers,
            timeoutMs: deps.config.providerTimeoutMs,
          });
          const output = deps.guardrails.inspectOutput(routed.result.content);
          redactions += output.redactions;
          const result: CompletionResult = { ...routed.result, content: output.content };
          const actualNano = costNano(
            routed.model.inputPerMillion,
            routed.model.outputPerMillion,
            result.promptTokens,
            result.completionTokens,
          );
          await deps.budget.adjust(reservation, nanoToUsd(actualNano));
          if (!routed.fellback && (flags.allowExact || flags.allowSemantic)) {
            await deps.cache.save(lookup, routed.model, result);
          }
          const latencyMs = Math.max(0, performance.now() - started);
          deps.metrics.record({
            ok: true,
            latencyMs,
            provider: result.provider,
            cache: "miss",
            costNano: actualNano,
            savedNano: 0,
            fellback: routed.fellback,
            redactions,
            attempts: routed.attempts,
          });
          span.setAttribute("gateway.cache", "miss");
          span.setAttribute("gen_ai.system", result.provider);
          span.setAttribute("gen_ai.response.model", routed.model.id);
          span.setAttribute("gen_ai.usage.input_tokens", result.promptTokens);
          span.setAttribute("gen_ai.usage.output_tokens", result.completionTokens);
          span.setAttribute("gateway.fallback", routed.fellback);
          const body = formatCompletion({
            requestedModel: request.model,
            servedModel: routed.model.id,
            result,
            cache: "miss",
            costUsd: nanoToUsd(actualNano),
            savedUsd: 0,
            latencyMs,
            fellback: routed.fellback,
            attempts: routed.attempts,
            redactions,
          });
          void publishLangfuse(
            deps,
            apiKey,
            request,
            messages,
            body,
            result.provider,
            "miss",
            latencyMs,
            nanoToUsd(actualNano),
          );
          return { body, headers: responseHeaders(body, rpm) };
        } catch (error) {
          await deps.budget.refund(reservation);
          throw error;
        }
      } catch (error) {
        if (error instanceof GatewayError) {
          const latencyMs = Math.max(0, performance.now() - started);
          deps.metrics.record({
            ok: false,
            latencyMs,
            provider: "none",
            cache: "miss",
            costNano: 0,
            savedNano: 0,
            fellback: false,
            redactions,
            attempts: error.attempts ?? [],
            quotaRejected: error.statusCode === 429,
            blocked: error.code === "guardrail_blocked",
          });
        }
        throw error;
      }
    },
  );
}

function responseHeaders(
  body: Record<string, unknown>,
  rpm: { limit: number; remaining: number },
): Record<string, string> {
  const gateway = body.gateway as Record<string, unknown>;
  return {
    "x-gateway-provider": String(gateway.provider ?? ""),
    "x-gateway-cache": String(gateway.cache ?? ""),
    "x-gateway-cost-usd": String(gateway.cost_usd ?? 0),
    "x-gateway-cost-saved-usd": String(gateway.cost_saved_usd ?? 0),
    "x-gateway-latency-ms": String(gateway.latency_ms ?? 0),
    "x-ratelimit-limit-requests": String(rpm.limit),
    "x-ratelimit-remaining-requests": String(rpm.remaining),
  };
}

function formatCompletion(input: {
  requestedModel: string;
  servedModel: string;
  result: CompletionResult;
  cache: CacheKind;
  costUsd: number;
  savedUsd: number;
  latencyMs: number;
  fellback: boolean;
  attempts: Attempt[];
  redactions: number;
  score?: number;
}): Record<string, unknown> {
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: input.servedModel,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: input.result.content },
        finish_reason: input.result.finishReason,
      },
    ],
    usage: {
      prompt_tokens: input.result.promptTokens,
      completion_tokens: input.result.completionTokens,
      total_tokens: input.result.promptTokens + input.result.completionTokens,
    },
    gateway: {
      provider: input.result.provider,
      requested_model: input.requestedModel,
      served_model: input.servedModel,
      upstream_model: input.result.upstreamModel,
      cache: input.cache,
      semantic_score: input.score ?? null,
      fellback: input.fellback,
      attempts: input.attempts.map((attempt) => `${attempt.modelId}:${attempt.outcome}`),
      cost_usd: input.costUsd,
      cost_saved_usd: input.savedUsd,
      latency_ms: input.latencyMs,
      redactions: input.redactions,
    },
  };
}

function publishLangfuse(
  deps: ChatDeps,
  apiKey: ApiKey,
  request: ChatRequest,
  messages: ChatMessage[],
  body: Record<string, unknown>,
  provider: string,
  cache: string,
  latencyMs: number,
  costUsd: number,
): Promise<void> {
  if (!deps.config.langfusePublicKey || !deps.config.langfuseSecretKey) return Promise.resolve();
  const usage = body.usage as { prompt_tokens: number; completion_tokens: number };
  const content = (body.choices as Array<{ message: { content: string } }>)[0]?.message.content ?? "";
  const now = new Date(deps.clock()).toISOString();
  const sendContent = deps.config.langfuseSendContent;
  const batch = buildLangfuseBatch({
    traceId: randomUUID(),
    generationId: randomUUID(),
    now,
    userId: apiKey.userId,
    model: request.model,
    provider,
    cache,
    latencyMs,
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    costUsd,
    messages: sendContent ? messages : undefined,
    output: sendContent ? content : undefined,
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
