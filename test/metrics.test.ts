import { describe, expect, it } from "vitest";
import { type MetricEvent, Metrics } from "../src/metrics/metrics.js";
import { LatencyWindow, percentile } from "../src/util/percentile.js";

function event(overrides: Partial<MetricEvent> = {}): MetricEvent {
  return {
    ok: true,
    latencyMs: 20,
    provider: "mock",
    cache: "miss",
    costNano: 1_000,
    savedNano: 0,
    fellback: false,
    redactions: 0,
    attempts: [{ provider: "mock", modelId: "mock", outcome: "ok", latencyMs: 18 }],
    ...overrides,
  };
}

describe("metricas", () => {
  it("soma pedidos, cache, custo e chamadas por provedor", () => {
    const metrics = new Metrics();
    metrics.record(event());
    metrics.record(event({ cache: "exact", costNano: 0, savedNano: 1_000, attempts: [] }));
    metrics.record(event({ cache: "semantic", costNano: 0, savedNano: 500, attempts: [] }));
    metrics.record(
      event({
        provider: "gemini",
        fellback: true,
        redactions: 2,
        redactionTypes: { email: 1, cpf: 1 },
        attempts: [
          { provider: "openai", modelId: "gpt-4o-mini", outcome: "error", latencyMs: 5 },
          { provider: "groq", modelId: "llama-3.3-70b", outcome: "skipped_unconfigured", latencyMs: 0 },
          { provider: "gemini", modelId: "gemini-2.0-flash", outcome: "ok", latencyMs: 9 },
        ],
      }),
    );
    metrics.record(event({ ok: false, provider: "none", costNano: 0, attempts: [], quotaRejected: true }));
    metrics.record(event({ ok: false, provider: "none", costNano: 0, attempts: [], blocked: true }));

    const stats = metrics.snapshot({ openai: "open" });
    expect(stats).toMatchObject({
      requests: 6,
      errors: 2,
      fallbacks: 1,
      quotaRejects: 1,
      guardrails: { blocked: 1, redactions: 2, redactionsByType: { email: 1, cpf: 1 } },
      cache: { exactHits: 1, semanticHits: 1, misses: 4 },
      cost: { usd: 0.000002, savedUsd: 0.0000015 },
      latencyMs: { samples: 4 },
    });
    expect(stats.cache.hitRate).toBeCloseTo(2 / 6);
    expect(stats.providers.mock).toMatchObject({ upstreamCalls: 1, cacheServes: 2, errors: 0 });
    expect(stats.providers.openai).toMatchObject({ upstreamCalls: 1, errors: 1, circuit: "open" });
    expect(stats.providers.gemini).toMatchObject({ upstreamCalls: 1, errors: 0, circuit: "unknown" });
    expect(stats.providers.groq).toBeUndefined();
  });

  it("devolve null, e nao zero, quando ainda nao ha amostra", () => {
    const stats = new Metrics().snapshot({});
    expect(stats.cache.hitRate).toBeNull();
    expect(stats.latencyMs).toEqual({ p50: null, p95: null, samples: 0 });
  });

  it("expoe contadores e um histograma cumulativo no formato do Prometheus", () => {
    const metrics = new Metrics();
    for (const latencyMs of [1, 7, 7, 300]) metrics.record(event({ latencyMs }));
    metrics.record(event({ ok: false, latencyMs: 9999, attempts: [] }));
    const text = metrics.prometheus({ mock: "closed", openai: "half_open" });

    expect(text).toContain("# TYPE llm_gateway_requests_total counter\nllm_gateway_requests_total 5\n");
    expect(text).toContain('llm_gateway_cache_requests_total{result="miss"} 5');
    expect(text).toContain("# TYPE llm_gateway_latency_ms histogram");
    expect(text).toContain('llm_gateway_latency_ms_bucket{le="5"} 1\n');
    expect(text).toContain('llm_gateway_latency_ms_bucket{le="10"} 3\n');
    expect(text).toContain('llm_gateway_latency_ms_bucket{le="250"} 3\n');
    expect(text).toContain('llm_gateway_latency_ms_bucket{le="500"} 4\n');
    expect(text).toContain('llm_gateway_latency_ms_bucket{le="+Inf"} 4\n');
    expect(text).toContain("llm_gateway_latency_ms_sum 315\n");
    expect(text).toContain("llm_gateway_latency_ms_count 4\n");
    expect(text).toContain('llm_gateway_provider_calls_total{provider="mock"} 4');
    expect(text).toContain('llm_gateway_circuit_state{provider="openai"} 1');
    expect(text).toContain('llm_gateway_latency_window_ms{quantile="0.95"} 300');

    // Todo nome de metrica tem TYPE declarado e nenhuma amostra fica orfa.
    const declared = new Set([...text.matchAll(/^# TYPE (\S+) /gm)].map((match) => match[1]));
    for (const line of text.split("\n").filter((item) => item && !item.startsWith("#"))) {
      const name = (line.match(/^[a-z_]+/)?.[0] ?? "").replace(/_(bucket|sum|count)$/, "");
      expect(declared.has(name), line).toBe(true);
    }
  });

  it("separa pedidos, tokens e custo por modelo, e so conta token de chamada ao provedor", () => {
    const metrics = new Metrics();
    metrics.record(event({ model: "gpt-4o-mini", promptTokens: 100, completionTokens: 40, costNano: 3_000 }));
    metrics.record(event({ model: "gpt-4o-mini", promptTokens: 10, completionTokens: 5, costNano: 500 }));
    metrics.record(
      event({
        model: "gpt-4o-mini",
        cache: "exact",
        promptTokens: 100,
        completionTokens: 40,
        costNano: 0,
        attempts: [],
      }),
    );
    metrics.record(event({ model: "mock", promptTokens: 7, completionTokens: 3 }));
    metrics.record(event({ ok: false, provider: "none", costNano: 0, attempts: [] }));

    expect(metrics.snapshot({}).models).toEqual({
      "gpt-4o-mini": { requests: 3, inputTokens: 110, outputTokens: 45, costUsd: 0.0000035 },
      mock: { requests: 1, inputTokens: 7, outputTokens: 3, costUsd: 0.000001 },
    });
    const text = metrics.prometheus({});
    expect(text).toContain('llm_gateway_model_requests_total{model="gpt-4o-mini"} 3\n');
    expect(text).toContain('llm_gateway_tokens_total{model="gpt-4o-mini",direction="input"} 110\n');
    expect(text).toContain('llm_gateway_tokens_total{model="gpt-4o-mini",direction="output"} 45\n');
    expect(text).toContain('llm_gateway_model_cost_usd_total{model="mock"} 0.000001\n');
  });

  it("mede o tempo ate o primeiro token so dos pedidos em streaming", () => {
    const metrics = new Metrics();
    metrics.record(event());
    for (const ttftMs of [4, 30, 600]) metrics.record(event({ ttftMs }));
    expect(metrics.snapshot({}).streamTtftMs).toEqual({ p50: 30, p95: 600, samples: 3 });
    const text = metrics.prometheus({});
    expect(text).toContain("# TYPE llm_gateway_stream_ttft_ms histogram");
    expect(text).toContain('llm_gateway_stream_ttft_ms_bucket{le="5"} 1\n');
    expect(text).toContain('llm_gateway_stream_ttft_ms_bucket{le="50"} 2\n');
    expect(text).toContain('llm_gateway_stream_ttft_ms_bucket{le="+Inf"} 3\n');
    expect(text).toContain("llm_gateway_stream_ttft_ms_sum 634\n");
    metrics.reset();
    expect(metrics.snapshot({})).toMatchObject({ models: {}, streamTtftMs: { samples: 0 } });
  });

  it("zera tudo no reset", () => {
    const metrics = new Metrics();
    metrics.record(event());
    metrics.reset();
    expect(metrics.snapshot({}).requests).toBe(0);
    expect(metrics.prometheus({})).toContain("llm_gateway_latency_ms_count 0");
  });
});

describe("janela de latencia", () => {
  it("usa nearest-rank e devolve null sem amostras", () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([10], 50)).toBe(10);
    const values = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    expect(percentile(values, 50)).toBe(5);
    expect(percentile(values, 95)).toBe(10);
    expect(percentile(values, 0)).toBe(1);
  });

  it("sobrescreve a amostra mais antiga quando enche", () => {
    const window = new LatencyWindow(3);
    for (const value of [1, 2, 3, 100, 200]) window.add(value);
    expect(window.count()).toBe(3);
    expect(window.values().sort((a, b) => a - b)).toEqual([3, 100, 200]);
    expect(window.p50()).toBe(100);
    window.reset();
    expect(window.count()).toBe(0);
    expect(window.p95()).toBeNull();
  });
});
