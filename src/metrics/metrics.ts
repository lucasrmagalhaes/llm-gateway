import type { Attempt, CacheKind } from "../types.js";
import { nanoToUsd } from "../util/money.js";
import { LatencyWindow } from "../util/percentile.js";
import type { CircuitState } from "../routing/circuit-breaker.js";

export interface MetricEvent {
  ok: boolean;
  latencyMs: number;
  provider: string;
  cache: CacheKind;
  costNano: number;
  savedNano: number;
  fellback: boolean;
  redactions: number;
  attempts: Attempt[];
  quotaRejected?: boolean;
  blocked?: boolean;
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
    misses: number;
    hitRate: number | null;
  };
  latencyMs: { p50: number | null; p95: number | null; samples: number };
  cost: { usd: number; savedUsd: number };
  fallbacks: number;
  quotaRejects: number;
  guardrails: { blocked: number; redactions: number };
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
  misses = 0;
  fallbacks = 0;
  quotaRejects = 0;
  guardrailBlocks = 0;
  guardrailRedactions = 0;
  costNano = 0;
  savedNano = 0;
  private readonly latency = new LatencyWindow(4096);
  private readonly providers = new Map<string, ProviderBucket>();

  private bucket(name: string): ProviderBucket {
    let bucket = this.providers.get(name);
    if (!bucket) {
      bucket = { upstreamCalls: 0, cacheServes: 0, errors: 0, costNano: 0, savedNano: 0, latency: new LatencyWindow(2048) };
      this.providers.set(name, bucket);
    }
    return bucket;
  }

  record(event: MetricEvent): void {
    this.requests += 1;
    if (!event.ok) this.errors += 1;
    if (event.blocked) this.guardrailBlocks += 1;
    if (event.quotaRejected) this.quotaRejects += 1;
    this.guardrailRedactions += event.redactions;
    if (event.cache === "exact") this.exactHits += 1;
    else if (event.cache === "semantic") this.semanticHits += 1;
    else this.misses += 1;
    if (event.fellback) this.fallbacks += 1;
    this.costNano += event.costNano;
    this.savedNano += event.savedNano;
    if (event.ok) this.latency.add(event.latencyMs);

    if (event.cache !== "miss") {
      const provider = this.bucket(event.provider || "cache");
      provider.cacheServes += 1;
      provider.savedNano += event.savedNano;
      return;
    }

    for (const attempt of event.attempts) {
      if (attempt.outcome === "skipped_unconfigured" || attempt.outcome === "skipped_circuit_open") continue;
      const target = this.bucket(attempt.provider);
      target.upstreamCalls += 1;
      if (attempt.outcome === "error") target.errors += 1;
      if (attempt.outcome === "ok") {
        target.latency.add(attempt.latencyMs);
        target.costNano += event.costNano;
      }
    }
  }

  reset(): void {
    this.requests = 0;
    this.errors = 0;
    this.exactHits = 0;
    this.semanticHits = 0;
    this.misses = 0;
    this.fallbacks = 0;
    this.quotaRejects = 0;
    this.guardrailBlocks = 0;
    this.guardrailRedactions = 0;
    this.costNano = 0;
    this.savedNano = 0;
    this.latency.reset();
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
      },
      providers,
    };
  }

  prometheus(circuits: Record<string, CircuitState>): string {
    const lines: string[] = [];
    const gauge = (name: string, help: string, value: number) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`);
    };
    gauge("llm_gateway_requests_total", "Pedidos de chat recebidos", this.requests);
    gauge("llm_gateway_errors_total", "Pedidos que terminaram em erro", this.errors);
    gauge("llm_gateway_cache_exact_hits_total", "Acertos de cache exato", this.exactHits);
    gauge("llm_gateway_cache_semantic_hits_total", "Acertos de cache semantico", this.semanticHits);
    gauge("llm_gateway_cache_misses_total", "Pedidos sem cache", this.misses);
    gauge("llm_gateway_fallbacks_total", "Pedidos atendidos por um provedor seguinte", this.fallbacks);
    gauge("llm_gateway_quota_rejected_total", "Pedidos recusados por cota", this.quotaRejects);
    gauge("llm_gateway_cost_usd_total", "Custo estimado cobrado", nanoToUsd(this.costNano));
    gauge("llm_gateway_cost_saved_usd_total", "Custo estimado evitado pelo cache", nanoToUsd(this.savedNano));

    lines.push(
      "# HELP llm_gateway_latency_ms Latencia dos pedidos bem sucedidos na janela recente (ate 4096 amostras)",
      "# TYPE llm_gateway_latency_ms histogram",
    );
    const samples = this.latency.values();
    const sum = samples.reduce((total, value) => total + value, 0);
    for (const bucket of BUCKETS) {
      const count = samples.filter((value) => value <= bucket).length;
      lines.push(`llm_gateway_latency_ms_bucket{le="${bucket}"} ${count}`);
    }
    lines.push(`llm_gateway_latency_ms_bucket{le="+Inf"} ${samples.length}`);
    lines.push(`llm_gateway_latency_ms_sum ${sum}`);
    lines.push(`llm_gateway_latency_ms_count ${samples.length}`);
    lines.push(`llm_gateway_latency_ms_p50 ${this.latency.p50() ?? 0}`);
    lines.push(`llm_gateway_latency_ms_p95 ${this.latency.p95() ?? 0}`);

    lines.push("# HELP llm_gateway_circuit Estado do disjuntor: 0 fechado, 1 meio aberto, 2 aberto", "# TYPE llm_gateway_circuit gauge");
    const circuitValue: Record<CircuitState, number> = { closed: 0, half_open: 1, open: 2 };
    for (const [provider, state] of Object.entries(circuits)) {
      lines.push(`llm_gateway_circuit{provider="${provider}"} ${circuitValue[state]}`);
    }
    return `${lines.join("\n")}\n`;
  }
}
