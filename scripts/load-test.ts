import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import { buildApp } from "../src/app.js";
import {
  buildWorkload,
  inspectWorkload,
  isSemanticFalsePositive,
  type RequestKind,
  type WorkItem,
  type Workload,
} from "../src/benchmark/workload.js";
import type { StatsSnapshot } from "../src/metrics/metrics.js";

const require = createRequire(import.meta.url);
const autocannon = require("autocannon") as (options: Record<string, unknown>) => Promise<AutocannonResult>;

interface AutocannonResult {
  duration: number;
  sampleInt: number;
  requests: { average: number; total: number; sent: number };
  latency: { average: number; p50: number; p90: number; p97_5: number; max: number };
  errors: number;
  non2xx: number;
  timeouts: number;
  "2xx": number;
}

interface KindTally {
  requests: number;
  exact: number;
  semantic: number;
  miss: number;
  other: number;
}

interface Classification {
  responses: number;
  httpErrors: number;
  byKind: Record<RequestKind, KindTally>;
  semanticTruePositives: number;
  semanticFalsePositives: number;
  falsePositiveExamples: Array<{ kind: RequestKind; prompt: string; echoed: string }>;
}

const amount = Number(process.env.LOAD_AMOUNT ?? 600);
const requestedConnections = Number(process.env.LOAD_CONNECTIONS ?? 20);
const mockLatencyMs = Number(process.env.MOCK_LATENCY_MS ?? 30);
const port = Number(process.env.LOAD_PORT ?? 0);
const key = "sk-load-lucas";

function emptyTally(): KindTally {
  return { requests: 0, exact: 0, semantic: 0, miss: 0, other: 0 };
}

function emptyClassification(): Classification {
  return {
    responses: 0,
    httpErrors: 0,
    byKind: {
      primeira: emptyTally(),
      exata: emptyTally(),
      parafrase: emptyTally(),
      unica: emptyTally(),
    },
    semanticTruePositives: 0,
    semanticFalsePositives: 0,
    falsePositiveExamples: [],
  };
}

function buildBody(content: string): string {
  return JSON.stringify({
    model: "mock",
    temperature: 0,
    max_tokens: 128,
    messages: [{ role: "user", content }],
  });
}

function classify(target: Classification, item: WorkItem, status: number, rawBody: string): void {
  target.responses += 1;
  const tally = target.byKind[item.kind];
  tally.requests += 1;
  if (status !== 200) {
    target.httpErrors += 1;
    tally.other += 1;
    return;
  }
  const parsed = JSON.parse(rawBody) as {
    choices?: Array<{ message?: { content?: string } }>;
    gateway?: { cache?: string };
  };
  const cache = parsed.gateway?.cache ?? "other";
  const content = parsed.choices?.[0]?.message?.content ?? "";
  if (cache === "exact") tally.exact += 1;
  else if (cache === "semantic") tally.semantic += 1;
  else if (cache === "miss") tally.miss += 1;
  else tally.other += 1;

  if (cache !== "semantic") return;
  if (isSemanticFalsePositive(item, cache, content)) {
    target.semanticFalsePositives += 1;
    if (target.falsePositiveExamples.length < 5) {
      const echoed = content.startsWith("Mock mock-1: ") ? content.slice("Mock mock-1: ".length) : content;
      target.falsePositiveExamples.push({ kind: item.kind, prompt: item.prompt, echoed });
    }
    return;
  }
  target.semanticTruePositives += 1;
}

async function main(): Promise<void> {
  const workload = buildWorkload(amount);
  const similarity = inspectWorkload(workload);
  const burstConnections = Math.min(requestedConnections, workload.burst.length);
  const app = await buildApp({
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      HOST: "127.0.0.1",
      PORT: String(port || 8099),
      GATEWAY_KEYS: `${key}:lucas:1000:1000000`,
      GATEWAY_PUBLIC_STATS: "true",
      MOCK_LATENCY_MS: String(mockLatencyMs),
      CACHE_TTL_SECONDS: "3600",
      SEMANTIC_CACHE_ENABLED: "true",
      GUARDRAIL_MODE: "redact",
    },
  });
  await app.listen({ host: "127.0.0.1", port });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("Porta do servidor indisponivel.");
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const uncached = await runPhase(base, "sem cache", "off", workload, burstConnections);
    const cached = await runPhase(base, "com cache", "on", workload, burstConnections);
    const savingsVsUncachedUsd = uncached.stats.cost.usd - cached.stats.cost.usd;
    const report = {
      measuredAt: new Date().toISOString(),
      node: process.version,
      platform: `${os.platform()} ${os.release()}`,
      cpu: os.cpus()[0]?.model ?? "desconhecido",
      cpuCount: os.cpus().length,
      memoryMb: Math.round(os.totalmem() / (1024 * 1024)),
      tool: "autocannon",
      toolVersion: require("autocannon/package.json").version as string,
      mockLatencyMs,
      connections: burstConnections,
      amount,
      composition: {
        ...workload.counts,
        total: workload.total,
        share: {
          exata: workload.counts.exata / workload.total,
          parafrase: workload.counts.parafrase / workload.total,
          textoNovo: (workload.counts.primeira + workload.counts.unica) / workload.total,
        },
      },
      similarityPrecheck: similarity,
      comparison: {
        costUncachedUsd: uncached.stats.cost.usd,
        costCachedUsd: cached.stats.cost.usd,
        savingsVsUncachedUsd,
        savingsRatio: uncached.stats.cost.usd === 0 ? null : savingsVsUncachedUsd / uncached.stats.cost.usd,
      },
      method: [
        "O servidor sobe em processo local com store em memoria e o provedor mock. Nao ha chave de provedor. O cache semantico, desligado por padrao, e ligado com SEMANTIC_CACHE_ENABLED=true.",
        `Cada chamada do mock espera ${mockLatencyMs} ms fixos antes de responder.`,
        `A carga tem ${workload.total} pedidos. ${workload.counts.exata} repetem palavra por palavra um texto ja visto (${share(workload.counts.exata, workload.total)}). ${workload.counts.parafrase} sao a mesma pergunta com as palavras em outra ordem (${share(workload.counts.parafrase, workload.total)}). ${workload.counts.unica} sao perguntas ineditas e ${workload.counts.primeira} sao a primeira ocorrencia do conjunto quente. Juntas, essas duas ultimas sao textos que ainda nao tinham sido vistos naquela posicao (${share(workload.counts.primeira + workload.counts.unica, workload.total)}).`,
        "As primeiras ocorrencias saem em serie, dentro da janela medida, para o texto existir antes da repeticao. Nao ha um aquecimento fora da contagem e os contadores nao sao zerados entre a serie e a rajada.",
        `A rajada de ${workload.burst.length} pedidos usa autocannon ${require("autocannon/package.json").version}, ${burstConnections} conexoes e sampleInt de 50 ms. A duracao do autocannon fecha nesse tick, entao pode passar ate 50 ms do ultimo byte.`,
        "A fase sem cache envia a mesma sequencia com x-gateway-cache: off. A fase com cache repete a sequencia do zero, com o cache vazio.",
        "p50 e p95 sao nearest-rank das amostras de performance.now() do gateway na fase inteira, lidas em GET /v1/gateway/stats. O autocannon nao publica p95. A latencia de cliente cobre so a rajada.",
        "O custo e o contador do gateway, no preco do modelo mock (0,50 e 1,50 USD por 1 milhao de tokens). A economia contra a fase sem cache e a diferenca dos dois custos totais. O contador costSavedUsd soma, nos acertos, o preco da resposta guardada.",
        "Falso positivo semantico: a resposta veio do cache semantico e o texto devolvido nao e a mesma pergunta. No mock, a resposta ecoa o prompt que foi armazenado, entao da para comparar. Pergunta inedita nao tem texto aceito. Parafrase aceita o enunciado original ou a propria reordenacao.",
        "A checagem similarityPrecheck roda o embedder local antes da carga. Ela nao entra na taxa de acerto. A taxa de falso positivo e so o que aconteceu nos pedidos.",
      ],
      phases: [uncached, cached],
    };

    const output = process.env.LOAD_OUTPUT;
    if (output) {
      await mkdir("benchmark", { recursive: true });
      await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
    }

    const problems: string[] = [];
    if (uncached.classification.responses !== workload.total)
      problems.push("a fase sem cache nao classificou todos os pedidos");
    if (cached.classification.responses !== workload.total)
      problems.push("a fase com cache nao classificou todos os pedidos");
    if (uncached.stats.cache.exactHits + uncached.stats.cache.semanticHits !== 0)
      problems.push("a fase sem cache registrou acerto");
    if (cached.stats.cache.exactHits < workload.counts.exata * 0.95)
      problems.push("acerto exato abaixo de 95% das repeticoes");
    if (cached.stats.cache.semanticHits < workload.counts.parafrase * 0.9)
      problems.push("acerto semantico abaixo de 90% das parafrases");
    if (!(uncached.stats.cost.usd > cached.stats.cost.usd)) problems.push("o custo sem cache nao ficou maior");
    if (!(savingsVsUncachedUsd > 0)) problems.push("a economia contra a fase sem cache ficou zerada");
    if (cached.classification.semanticFalsePositives > 0) {
      problems.push(
        `o cache semantico devolveu a resposta de outra pergunta ${cached.classification.semanticFalsePositives} vez(es)`,
      );
    }
    if (uncached.classification.httpErrors + cached.classification.httpErrors > 0)
      problems.push("houve erro HTTP na fase em serie");
    if (uncached.clientBurst.non2xx + cached.clientBurst.non2xx > 0)
      problems.push("houve resposta fora de 2xx na rajada");

    console.log(
      JSON.stringify(
        {
          composition: workload.counts,
          uncached: {
            hitRate: uncached.stats.cache.hitRate,
            p50: uncached.stats.latencyMs.p50,
            p95: uncached.stats.latencyMs.p95,
            cost: uncached.stats.cost.usd,
          },
          cached: {
            hitRate: cached.stats.cache.hitRate,
            exact: cached.stats.cache.exactHits,
            semantic: cached.stats.cache.semanticHits,
            p50: cached.stats.latencyMs.p50,
            p95: cached.stats.latencyMs.p95,
            cost: cached.stats.cost.usd,
            savedCounter: cached.stats.cost.savedUsd,
            falsePositives: cached.classification.semanticFalsePositives,
          },
          savingsVsUncachedUsd,
        },
        null,
        2,
      ),
    );
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

function share(count: number, total: number): string {
  return `${((count / total) * 100).toFixed(1)}%`;
}

async function runPhase(
  base: string,
  name: string,
  cache: "on" | "off",
  workload: Workload,
  connections: number,
): Promise<PhaseReport> {
  const reset = await fetch(`${base}/v1/gateway/stats/reset`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
  });
  if (!reset.ok) throw new Error(`Reset falhou: ${reset.status}`);

  const classification = emptyClassification();
  for (const item of workload.serial) {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "x-gateway-cache": cache,
      },
      body: buildBody(item.prompt),
    });
    classify(classification, item, response.status, await response.text());
  }

  const client = await runBurst(base, cache, workload.burst, connections, classification);
  const statsResponse = await fetch(`${base}/v1/gateway/stats`);
  if (!statsResponse.ok) throw new Error(`Stats falhou: ${statsResponse.status}`);
  const stats = (await statsResponse.json()) as StatsSnapshot;
  return { name, cache, stats, classification, clientBurst: client };
}

async function runBurst(
  base: string,
  cache: "on" | "off",
  burst: WorkItem[],
  connections: number,
  classification: Classification,
): Promise<PhaseReport["clientBurst"]> {
  let cursor = 0;
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${key}`,
    "x-gateway-cache": cache,
  };
  const result = await autocannon({
    url: base,
    connections,
    amount: burst.length,
    timeout: 20,
    sampleInt: 50,
    requests: [
      {
        method: "POST",
        path: "/v1/chat/completions",
        headers,
        setupRequest: (
          request: { method: string; path: string; headers: Record<string, string>; body: string },
          context: { item?: WorkItem },
        ) => {
          const item = burst[cursor];
          cursor += 1;
          if (!item) return null;
          context.item = item;
          request.method = "POST";
          request.path = "/v1/chat/completions";
          request.headers = headers;
          request.body = buildBody(item.prompt);
          return request;
        },
        onResponse: (status: number, body: string | Buffer, context: { item?: WorkItem }) => {
          if (!context.item) return;
          const text = typeof body === "string" ? body : body.toString("utf8");
          classify(classification, context.item, status, text);
        },
      },
    ],
  });
  if (cursor !== burst.length) {
    throw new Error(`A rajada consumiu ${cursor} pedidos e a lista tinha ${burst.length}.`);
  }
  return {
    requests: result.requests.total,
    durationSec: result.duration,
    requestsPerSec: result.duration > 0 ? result.requests.total / result.duration : null,
    latencyMs: {
      average: result.latency.average,
      p50: result.latency.p50,
      p90: result.latency.p90,
      p97_5: result.latency.p97_5,
      max: result.latency.max,
    },
    errors: result.errors,
    non2xx: result.non2xx,
    timeouts: result.timeouts,
    status2xx: result["2xx"],
  };
}

interface PhaseReport {
  name: string;
  cache: "on" | "off";
  stats: StatsSnapshot;
  classification: Classification;
  clientBurst: {
    requests: number;
    durationSec: number;
    requestsPerSec: number | null;
    latencyMs: { average: number; p50: number; p90: number; p97_5: number; max: number };
    errors: number;
    non2xx: number;
    timeouts: number;
    status2xx: number;
  };
}

await main();
