import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { ResponseCache } from "./cache/cache.js";
import { HashingEmbedder } from "./cache/embeddings.js";
import { loadCatalog } from "./catalog.js";
import { type ChatDeps, handleChat, handleChatStream } from "./chat/handle-chat.js";
import { InFlight } from "./chat/in-flight.js";
import { SignatureStore } from "./chat/signatures.js";
import { type AppConfig, authenticate, DEMO_KEY, loadConfig } from "./config.js";
import { GatewayError } from "./errors.js";
import { Guardrails } from "./guardrails/guardrails.js";
import { parseChatRequest } from "./http/chat-request.js";
import { renderDashboard } from "./http/dashboard-html.js";
import { Metrics } from "./metrics/metrics.js";
import type { FetchImpl } from "./providers/http.js";
import { createProviders } from "./providers/index.js";
import { BudgetService } from "./quota/budget.js";
import { BreakerRegistry, type Clock } from "./routing/circuit-breaker.js";
import { createStore, type Store } from "./store/store.js";
import type { ApiKey } from "./types.js";

export interface BuildOptions {
  env?: NodeJS.ProcessEnv;
  store?: Store;
  fetchImpl?: FetchImpl;
  clock?: Clock;
}

function requireKey(authorization: string | undefined, config: AppConfig): ApiKey {
  try {
    return authenticate(authorization, config.keys);
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "AuthMissing" || name === "AuthInvalid") {
      throw new GatewayError(
        401,
        error instanceof Error ? error.message : "Nao autorizado.",
        "authentication_error",
        name === "AuthMissing" ? "missing_api_key" : "invalid_api_key",
      );
    }
    throw error;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const config = loadConfig(options.env ?? process.env);
  const store = options.store ?? (await createStore(config.redisUrl));
  const clock = options.clock ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const metrics = new Metrics();
  const breakers = new BreakerRegistry(config.circuitFailureThreshold, config.circuitResetMs, clock);
  const providers = createProviders(config, fetchImpl);
  const cache = new ResponseCache(
    store,
    new HashingEmbedder(),
    config.cacheTtlSeconds,
    config.semanticThreshold,
    config.semanticMaxEntries,
  );
  await cache.load();
  const budget = new BudgetService(store, clock);
  const guardrails = new Guardrails(config.guardrailMode, 32_000);
  const catalog = loadCatalog(config.catalogFile);
  const deps: ChatDeps = {
    config,
    catalog,
    cache,
    budget,
    guardrails,
    signatures: new SignatureStore(store),
    completions: new InFlight(),
    streams: new InFlight(),
    metrics,
    providers,
    breakers,
    clock,
    fetchImpl,
  };

  const app = Fastify({
    logger: config.logLevel === "silent" ? false : { level: config.logLevel },
    genReqId: () => randomUUID(),
    requestIdHeader: "x-request-id",
  });

  app.addHook("onClose", async () => {
    await store.close();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof GatewayError) {
      return reply.status(error.statusCode).send({
        error: { message: error.message, type: error.type, code: error.code },
      });
    }
    request.log.error({ err: error }, "erro interno");
    return reply.status(500).send({
      error: { message: "Erro interno do gateway.", type: "api_error", code: "internal_error" },
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({
      error: { message: "Rota nao encontrada.", type: "invalid_request_error", code: "not_found" },
    });
  });

  app.get("/health", async () => {
    const circuits = breakers.snapshot();
    const providerStatus: Record<string, { configured: boolean; circuit: string }> = {};
    for (const [name, provider] of providers) {
      providerStatus[name] = {
        configured: provider.isConfigured(),
        circuit: circuits[name] ?? "closed",
      };
    }
    return {
      status: "ok",
      service: "llm-gateway",
      store: config.redisUrl ? "redis" : "memory",
      providers: providerStatus,
    };
  });

  const demoKeyActive = config.nodeEnv !== "production" && config.keys.some((key) => key.secret === DEMO_KEY);
  const dashboardHtml = renderDashboard(demoKeyActive ? DEMO_KEY : "");
  app.get("/", async (_request, reply) => {
    reply.type("text/html; charset=utf-8").send(dashboardHtml);
  });
  app.get("/dashboard", async (_request, reply) => {
    reply.type("text/html; charset=utf-8").send(dashboardHtml);
  });

  const allowStats = (authorization: string | undefined) => {
    if (config.publicStats) return;
    requireKey(authorization, config);
  };

  app.get("/v1/gateway/stats", async (request) => {
    allowStats(headerValue(request.headers.authorization));
    return metrics.snapshot(breakers.snapshot());
  });

  app.get("/metrics", async (request, reply) => {
    allowStats(headerValue(request.headers.authorization));
    reply.type("text/plain; version=0.0.4").send(metrics.prometheus(breakers.snapshot()));
  });

  app.post("/v1/gateway/stats/reset", async (request) => {
    requireKey(headerValue(request.headers.authorization), config);
    metrics.reset();
    return { ok: true };
  });

  app.get("/v1/gateway/budget", async (request) => {
    const apiKey = requireKey(headerValue(request.headers.authorization), config);
    return budget.snapshot(apiKey);
  });

  app.get("/v1/models", async (request) => {
    requireKey(headerValue(request.headers.authorization), config);
    return {
      object: "list",
      data: catalog.list().map((model) => ({
        id: model.id,
        object: "model",
        owned_by: model.provider,
        description: model.description,
        fallbacks: model.fallbacks,
      })),
    };
  });

  app.post("/v1/chat/completions", async (request, reply) => {
    const apiKey = requireKey(headerValue(request.headers.authorization), config);
    const { request: chatRequest, stream: streaming } = parseChatRequest(request.body);
    const chatHeaders = {
      fallback: headerValue(request.headers["x-gateway-fallback"]),
      cache: headerValue(request.headers["x-gateway-cache"]),
    };

    if (streaming) {
      // Se o cliente fechar a conexão, antes ou depois do primeiro pedaço, a chamada ao provedor é cancelada.
      const disconnect = new AbortController();
      reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) disconnect.abort();
      });
      const stream = await handleChatStream(deps, apiKey, chatRequest, chatHeaders, disconnect.signal);
      return reply
        .headers(stream.headers)
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-cache, no-transform")
        .header("x-accel-buffering", "no")
        .send(Readable.from(stream.frames));
    }

    const result = await handleChat(deps, apiKey, chatRequest, chatHeaders);
    reply.headers(result.headers);
    return result.body;
  });

  return app;
}
