import type { CircuitState } from "../routing/circuit-breaker.js";
import { failedCostNano } from "../routing/router.js";
import type { Attempt, CacheKind } from "../types.js";
import { nanoToUsd } from "../util/money.js";
import { LatencyWindow } from "../util/percentile.js";

export interface MetricEvent {
  ok: boolean;
  latencyMs: number;
  provider: string;
  cache: CacheKind;
  costNano: number;
  savedNano: number;
  fellback: boolean;
  redactions: number;
  /** Redações por tipo de dado (email, cpf...). Sem isso, só o total é contado. */
  redactionTypes?: Record<string, number>;
  attempts: Attempt[];
  quotaRejected?: boolean;
  blocked?: boolean;
  /** Modelo do catálogo que atendeu. Sem ele, o pedido não entra nas séries por modelo. */
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  /** Só em streaming: tempo até o primeiro evento do provedor, com as tentativas de fallback incluídas. */
  ttftMs?: number;
}

interface ModelBucket {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costNano: number;
}

/** Histograma cumulativo. Só cresce, como o Prometheus espera de um histograma. */
class Histogram {
  readonly buckets = BUCKETS.map(() => 0);
  sum = 0;
  count = 0;

  observe(value: number): void {
    this.sum += value;
    this.count += 1;
    BUCKETS.forEach((limit, index) => {
      if (value <= limit) this.buckets[index] = (this.buckets[index] ?? 0) + 1;
    });
  }

  reset(): void {
    this.buckets.fill(0);
    this.sum = 0;
    this.count = 0;
  }

  lines(name: string, help: string): string[] {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
    BUCKETS.forEach((limit, index) => {
      lines.push(`${name}_bucket{le="${limit}"} ${this.buckets[index] ?? 0}`);
    });
    lines.push(`${name}_bucket{le="+Inf"} ${this.count}`, `${name}_sum ${this.sum}`, `${name}_count ${this.count}`);
    return lines;
  }
}

interface ProviderBucket {
  upstreamCalls: number;
  cacheServes: number;
  errors: number;
  costNano: number;
  savedNano: number;
  latency: LatencyWindow;
}

export interface StatsSnapshot {
  uptimeSec: number;
  requests: number;
  errors: number;
  cache: {
    exactHits: number;
    semanticHits: number;
    /** Pedidos que dividiram a chamada de outro idêntico, já em andamento. Não entram em hitRate. */
    coalesced: number;
    misses: number;
    hitRate: number | null;
  };
  latencyMs: { p50: number | null; p95: number | null; samples: number };
  cost: { usd: number; savedUsd: number };
  fallbacks: number;
  quotaRejects: number;
  guardrails: { blocked: number; redactions: number; redactionsByType: Record<string, number> };
  /** Tempo até o primeiro evento do provedor, nos pedidos com streaming. */
  streamTtftMs: { p50: number | null; p95: number | null; samples: number };
  /** Por modelo que atendeu. Tokens e custo só contam chamadas ao provedor. Acerto de cache conta em requests. */
  models: Record<string, { requests: number; inputTokens: number; outputTokens: number; costUsd: number }>;
  providers: Record<
    string,
    {
      upstreamCalls: number;
      cacheServes: number;
      errors: number;
      circuit: CircuitState | "unknown";
      latencyMs: { p50: number | null; p95: number | null; samples: number };
      costUsd: number;
      savedUsd: number;
    }
  >;
}

const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

export class Metrics {
  private readonly startedAt = Date.now();
  requests = 0;
  errors = 0;
  exactHits = 0;
  semanticHits = 0;
  coalesced = 0;
  misses = 0;
  fallbacks = 0;
  quotaRejects = 0;
  guardrailBlocks = 0;
  guardrailRedactions = 0;
  private readonly redactionsByType = new Map<string, number>();
  costNano = 0;
  savedNano = 0;
  private readonly latency = new LatencyWindow(4096);
  private readonly histogram = new Histogram();
  private readonly ttft = new LatencyWindow(4096);
  private readonly ttftHistogram = new Histogram();
  private readonly models = new Map<string, ModelBucket>();
  private readonly providers = new Map<string, ProviderBucket>();

  private bucket(name: string): ProviderBucket {
    let bucket = this.providers.get(name);
    if (!bucket) {
      bucket = {
        upstreamCalls: 0,
        cacheServes: 0,
        errors: 0,
        costNano: 0,
        savedNano: 0,
        latency: new LatencyWindow(2048),
      };
      this.providers.set(name, bucket);
    }
    return bucket;
  }

  private modelBucket(id: string): ModelBucket {
    const model = this.models.get(id) ?? { requests: 0, inputTokens: 0, outputTokens: 0, costNano: 0 };
    this.models.set(id, model);
    return model;
  }

  record(event: MetricEvent): void {
    this.requests += 1;
    if (!event.ok) this.errors += 1;
    if (event.blocked) this.guardrailBlocks += 1;
    if (event.quotaRejected) this.quotaRejects += 1;
    this.guardrailRedactions += event.redactions;
    for (const [type, amount] of Object.entries(event.redactionTypes ?? {})) {
      this.redactionsByType.set(type, (this.redactionsByType.get(type) ?? 0) + amount);
    }
    if (event.cache === "exact") this.exactHits += 1;
    else if (event.cache === "semantic") this.semanticHits += 1;
    else if (event.cache === "coalesced") this.coalesced += 1;
    else this.misses += 1;
    if (event.fellback) this.fallbacks += 1;
    this.costNano += event.costNano;
    this.savedNano += event.savedNano;
    if (event.ok) {
      this.latency.add(event.latencyMs);
      this.histogram.observe(event.latencyMs);
    }
    if (event.ttftMs !== undefined) {
      this.ttft.add(event.ttftMs);
      this.ttftHistogram.observe(event.ttftMs);
    }
    // O custo do pedido inclui as tentativas que falharam. Cada parte fica com o provedor e o modelo que a gerou.
    const servedNano = event.costNano - (event.cache === "miss" ? failedCostNano(event.attempts) : 0);
    if (event.model) {
      const model = this.modelBucket(event.model);
      model.requests += 1;
      model.costNano += servedNano;
      if (event.cache === "miss") {
        model.inputTokens += event.promptTokens ?? 0;
        model.outputTokens += event.completionTokens ?? 0;
      }
    }

    if (event.cache !== "miss") {
      if (!event.ok) return;
      const provider = this.bucket(event.provider || "cache");
      provider.cacheServes += 1;
      provider.savedNano += event.savedNano;
      return;
    }

    for (const attempt of event.attempts) {
      if (attempt.outcome !== "ok" && attempt.outcome !== "error") continue;
      const target = this.bucket(attempt.provider);
      target.upstreamCalls += 1;
      if (attempt.outcome === "error") target.errors += 1;
      if (attempt.costNano) {
        target.costNano += attempt.costNano;
        this.modelBucket(attempt.modelId).costNano += attempt.costNano;
      }
      if (attempt.outcome === "ok") {
        target.latency.add(attempt.latencyMs);
        target.costNano += servedNano;
      }
    }
  }

  reset(): void {
    this.requests = 0;
    this.errors = 0;
    this.exactHits = 0;
    this.semanticHits = 0;
    this.coalesced = 0;
    this.misses = 0;
    this.fallbacks = 0;
    this.quotaRejects = 0;
    this.guardrailBlocks = 0;
    this.guardrailRedactions = 0;
    this.redactionsByType.clear();
    this.costNano = 0;
    this.savedNano = 0;
    this.latency.reset();
    this.histogram.reset();
    this.ttft.reset();
    this.ttftHistogram.reset();
    this.models.clear();
    this.providers.clear();
  }

  snapshot(circuits: Record<string, CircuitState>): StatsSnapshot {
    const hits = this.exactHits + this.semanticHits;
    const providers: StatsSnapshot["providers"] = {};
    const names = new Set<string>([...this.providers.keys(), ...Object.keys(circuits)]);
    for (const name of names) {
      const bucket = this.providers.get(name);
      providers[name] = {
        upstreamCalls: bucket?.upstreamCalls ?? 0,
        cacheServes: bucket?.cacheServes ?? 0,
        errors: bucket?.errors ?? 0,
        circuit: circuits[name] ?? "unknown",
        latencyMs: {
          p50: bucket?.latency.p50() ?? null,
          p95: bucket?.latency.p95() ?? null,
          samples: bucket?.latency.count() ?? 0,
        },
        costUsd: nanoToUsd(bucket?.costNano ?? 0),
        savedUsd: nanoToUsd(bucket?.savedNano ?? 0),
      };
    }
    return {
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      requests: this.requests,
      errors: this.errors,
      cache: {
        exactHits: this.exactHits,
        semanticHits: this.semanticHits,
        coalesced: this.coalesced,
        misses: this.misses,
        hitRate: this.requests === 0 ? null : hits / this.requests,
      },
      latencyMs: {
        p50: this.latency.p50(),
        p95: this.latency.p95(),
        samples: this.latency.count(),
      },
      cost: {
        usd: nanoToUsd(this.costNano),
        savedUsd: nanoToUsd(this.savedNano),
      },
      fallbacks: this.fallbacks,
      quotaRejects: this.quotaRejects,
      guardrails: {
        blocked: this.guardrailBlocks,
        redactions: this.guardrailRedactions,
        redactionsByType: Object.fromEntries(this.redactionsByType),
      },
      streamTtftMs: { p50: this.ttft.p50(), p95: this.ttft.p95(), samples: this.ttft.count() },
      models: Object.fromEntries(
        [...this.models.entries()].map(([id, model]) => [
          id,
          {
            requests: model.requests,
            inputTokens: model.inputTokens,
            outputTokens: model.outputTokens,
            costUsd: nanoToUsd(model.costNano),
          },
        ]),
      ),
      providers,
    };
  }

  /** Formato de exposição de texto do Prometheus (versão 0.0.4). */
  prometheus(circuits: Record<string, CircuitState>): string {
    const lines: string[] = [];
    const metric = (
      type: "counter" | "gauge",
      name: string,
      help: string,
      samples: Array<[labels: string, value: number]>,
    ) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
    };
    const counter = (name: string, help: string, value: number) => metric("counter", name, help, [["", value]]);

    counter("llm_gateway_requests_total", "Pedidos de chat recebidos", this.requests);
    counter("llm_gateway_errors_total", "Pedidos que terminaram em erro", this.errors);
    metric("counter", "llm_gateway_cache_requests_total", "Pedidos por resultado do cache", [
      ['{result="exact"}', this.exactHits],
      ['{result="semantic"}', this.semanticHits],
      ['{result="coalesced"}', this.coalesced],
      ['{result="miss"}', this.misses],
    ]);
    counter("llm_gateway_fallbacks_total", "Pedidos atendidos por um provedor de reserva", this.fallbacks);
    counter("llm_gateway_quota_rejected_total", "Pedidos recusados por cota", this.quotaRejects);
    counter("llm_gateway_guardrail_blocked_total", "Pedidos bloqueados pelos guardrails", this.guardrailBlocks);
    counter("llm_gateway_guardrail_redactions_total", "Trechos redigidos pelos guardrails", this.guardrailRedactions);
    metric(
      "counter",
      "llm_gateway_guardrail_redactions_by_type_total",
      "Trechos redigidos, por tipo de dado",
      [...this.redactionsByType.entries()].map(([type, amount]) => [`{type="${type}"}`, amount]),
    );
    counter("llm_gateway_cost_usd_total", "Custo estimado cobrado", nanoToUsd(this.costNano));
    counter("llm_gateway_cost_saved_usd_total", "Custo estimado evitado pelo cache", nanoToUsd(this.savedNano));

    const providers = [...this.providers.entries()];
    const label = (name: string) => `{provider="${name}"}`;
    metric(
      "counter",
      "llm_gateway_provider_calls_total",
      "Chamadas feitas a cada provedor",
      providers.map(([name, bucket]) => [label(name), bucket.upstreamCalls]),
    );
    metric(
      "counter",
      "llm_gateway_provider_errors_total",
      "Chamadas a cada provedor que falharam",
      providers.map(([name, bucket]) => [label(name), bucket.errors]),
    );

    const models = [...this.models.entries()];
    metric(
      "counter",
      "llm_gateway_model_requests_total",
      "Pedidos atendidos por modelo, inclusive pelo cache",
      models.map(([id, model]) => [`{model="${id}"}`, model.requests]),
    );
    metric(
      "counter",
      "llm_gateway_tokens_total",
      "Tokens cobrados pelos provedores, por modelo e direcao",
      models.flatMap(
        ([id, model]): Array<[string, number]> => [
          [`{model="${id}",direction="input"}`, model.inputTokens],
          [`{model="${id}",direction="output"}`, model.outputTokens],
        ],
      ),
    );
    metric(
      "counter",
      "llm_gateway_model_cost_usd_total",
      "Custo estimado cobrado, por modelo",
      models.map(([id, model]) => [`{model="${id}"}`, nanoToUsd(model.costNano)]),
    );

    lines.push(
      ...this.histogram.lines("llm_gateway_latency_ms", "Latencia dos pedidos bem sucedidos, em milissegundos"),
      ...this.ttftHistogram.lines(
        "llm_gateway_stream_ttft_ms",
        "Tempo ate o primeiro evento do provedor nos pedidos com streaming, em milissegundos",
      ),
    );

    metric(
      "gauge",
      "llm_gateway_latency_window_ms",
      "Percentil nearest-rank na janela dos ultimos 4096 pedidos bem sucedidos",
      [
        ['{quantile="0.5"}', this.latency.p50() ?? 0],
        ['{quantile="0.95"}', this.latency.p95() ?? 0],
      ],
    );

    const circuitValue: Record<CircuitState, number> = { closed: 0, half_open: 1, open: 2 };
    metric(
      "gauge",
      "llm_gateway_circuit_state",
      "Estado do disjuntor: 0 fechado, 1 meio aberto, 2 aberto",
      Object.entries(circuits).map(([provider, state]) => [label(provider), circuitValue[state]]),
    );
    return `${lines.join("\n")}\n`;
  }
}
