import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ResponseCache } from "./cache/cache.js";
import { HashingEmbedder } from "./cache/embeddings.js";
import { loadCatalog } from "./catalog.js";
import { CallStateStore } from "./chat/call-state.js";
import { type ChatDeps, handleChat, handleChatStream } from "./chat/handle-chat.js";
import { InFlight } from "./chat/in-flight.js";
import { type AppConfig, authenticate, configWarnings, DEMO_KEY, loadConfig } from "./config.js";
import { GatewayError } from "./errors.js";
import { Guardrails, redactSensitive } from "./guardrails/guardrails.js";
import { parseChatRequest } from "./http/chat-request.js";
import { renderDashboard } from "./http/dashboard-html.js";
import { Metrics } from "./metrics/metrics.js";
import { errorMessage } from "./observability/semconv.js";
import { NOOP_TRACE, type RequestTrace, Telemetry } from "./observability/telemetry.js";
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
  /**
   * Telemetria ligada por `startTelemetry`, com os provedores do próprio gateway, ou montada pelos
   * testes. Sem ela, fica desligada.
   */
  telemetry?: Telemetry;
  /** Destino do log. Sem ele, a saída padrão. */
  logStream?: { write(line: string): void };
}

/** Bastante para o motivo de uma recusa, e pouco para uma resposta de erro enorme não encher o log. */
const MAX_LOGGED_DETAIL = 500;

/** O texto do provedor pode repetir o pedido ou a chave: sai redigido mesmo com GUARDRAIL_MODE=off. */
function loggedDetail(detail: string | undefined): string | undefined {
  // A sobra no corte evita que um dado partido no limite escape da redação.
  return detail ? redactSensitive(detail.slice(0, 2 * MAX_LOGGED_DETAIL)).text.slice(0, MAX_LOGGED_DETAIL) : undefined;
}

const INVALID_JSON = { status: 400, message: "O corpo do pedido nao e um JSON valido.", code: "invalid_json" };
/** Erros do Fastify na leitura do corpo. Um JSON com a chave __proto__ chega como inválido. */
const BODY_ERRORS: Record<string, { status: number; message: string; code: string } | undefined> = {
  FST_ERR_CTP_INVALID_JSON_BODY: INVALID_JSON,
  FST_ERR_CTP_EMPTY_JSON_BODY: INVALID_JSON,
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: {
    status: 400,
    message: "O tamanho do corpo nao bate com o cabecalho Content-Length.",
    code: "validation_error",
  },
  FST_ERR_CTP_BODY_TOO_LARGE: { status: 413, message: "O corpo do pedido passa de 1 MB.", code: "body_too_large" },
  FST_ERR_CTP_INVALID_MEDIA_TYPE: {
    status: 415,
    message: "O corpo do pedido precisa ser JSON, com o cabecalho content-type: application/json.",
    code: "unsupported_media_type",
  },
};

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

/** Span do servidor de um pedido de chat, aberto antes da leitura do corpo. */
function startTrace(telemetry: Telemetry, request: FastifyRequest, onError: (error: unknown) => void): RequestTrace {
  return telemetry.startRequest(
    {
      method: request.method,
      path: request.url.split("?")[0] ?? request.url,
      scheme: request.protocol,
      host: request.hostname,
      port: request.port ?? undefined,
      userAgent: headerValue(request.headers["user-agent"]),
      protocolVersion: request.raw.httpVersion,
      requestId: request.id,
      headers: request.headers,
    },
    onError,
  );
}

export async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? process.env;
  const config = loadConfig(env);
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
  const guardrails = new Guardrails(config.guardrailMode, config.maxInputChars);
  const catalog = loadCatalog(config.catalogFile);
  const telemetry = options.telemetry ?? Telemetry.disabled();

  const app = Fastify({
    logger: config.logLevel === "silent" ? false : { level: config.logLevel, stream: options.logStream },
    genReqId: () => randomUUID(),
    requestIdHeader: "x-request-id",
  });
  // O Fastify entrega text/plain como texto, e o pedido seria recusado por falta de campos que estão nele.
  app.removeContentTypeParser("text/plain");
  for (const warning of configWarnings(config, env)) app.log.warn(warning);

  // Falha da observabilidade, ao enviar ao Langfuse ou dentro da telemetria, não derruba o pedido.
  // Vira um aviso no log, uma vez por mensagem seguida, para um destino fora do ar não inundar o log.
  let lastObservationError = "";
  const onObservationError = (error: unknown) => {
    const message = errorMessage(error);
    if (message === lastObservationError) return;
    lastObservationError = message;
    app.log.warn({ err: error }, "falha na observabilidade");
  };
  telemetry.observeCircuits(() => breakers.snapshot(), onObservationError);

  const deps: ChatDeps = {
    config,
    catalog,
    cache,
    budget,
    guardrails,
    callState: new CallStateStore(store),
    completions: new InFlight(),
    streams: new InFlight(),
    metrics,
    providers,
    breakers,
    clock,
    fetchImpl,
    onObservationError,
  };

  app.addHook("onClose", async () => {
    await store.close();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof GatewayError) {
      return reply.status(error.statusCode).send({
        error: { message: error.message, type: error.type, code: error.code },
      });
    }
    // O corpo que o Fastify recusa antes da rota é erro do cliente, e não do gateway.
    const rejected = error instanceof Error && BODY_ERRORS[(error as { code?: string }).code ?? ""];
    if (rejected) {
      const { status, message, code } = rejected;
      return reply.status(status).send({ error: { message, type: "invalid_request_error", code } });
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

  // Com a telemetria ligada, o span nasce antes da leitura do corpo e o fim da resposta fecha o que
  // a rota não fechou (como um corpo JSON inválido). O cliente que fecha a conexão no meio do envio
  // do corpo não chega à rota nem ao fim da resposta: o onRequestAbort fecha o span nesse caso, e
  // só nele, porque o Fastify só o chama com o corpo incompleto. Desligada, a rota não ganha hook nenhum.
  const traces = new WeakMap<FastifyRequest, RequestTrace>();
  const chatHooks = telemetry.enabled
    ? {
        onRequest: async (request: FastifyRequest) => {
          traces.set(request, startTrace(telemetry, request, onObservationError));
        },
        onResponse: async (request: FastifyRequest, reply: FastifyReply) => {
          traces.get(request)?.finish(reply.statusCode);
        },
        onRequestAbort: async (request: FastifyRequest) => {
          traces.get(request)?.abort();
        },
      }
    : {};

  app.post("/v1/chat/completions", chatHooks, async (request, reply) => {
    const trace = traces.get(request) ?? NOOP_TRACE;
    try {
      return await chatCompletion(request, reply, trace);
    } catch (error) {
      trace.fail(error);
      throw error;
    }
  });

  async function chatCompletion(request: FastifyRequest, reply: FastifyReply, trace: RequestTrace) {
    const apiKey = requireKey(headerValue(request.headers.authorization), config);
    const { request: chatRequest, stream: streaming } = parseChatRequest(request.body);
    const chatHeaders = {
      fallback: headerValue(request.headers["x-gateway-fallback"]),
      cache: headerValue(request.headers["x-gateway-cache"]),
    };
    const requestDeps: ChatDeps = {
      ...deps,
      onProviderError: ({ provider, errorType, message, detail }, model) =>
        request.log.warn({ provider, model: model.id, errorType, detail: loggedDetail(detail) }, message),
    };
    trace.describe({ model: chatRequest.model, stream: streaming, userId: apiKey.userId });

    if (streaming) {
      // Se o cliente fechar a conexão, antes ou depois do primeiro pedaço, a chamada ao provedor é cancelada.
      const disconnect = new AbortController();
      reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) disconnect.abort();
      });
      const stream = await handleChatStream(requestDeps, apiKey, chatRequest, chatHeaders, disconnect.signal, trace);
      return reply
        .headers(stream.headers)
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-cache, no-transform")
        .header("x-accel-buffering", "no")
        .send(Readable.from(stream.frames));
    }

    const result = await handleChat(requestDeps, apiKey, chatRequest, chatHeaders, trace);
    reply.headers(result.headers);
    return result.body;
  }

  return app;
}
