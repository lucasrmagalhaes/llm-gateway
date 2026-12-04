import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateAt, type LabeledPair, type ScoredPair, scorePairs } from "../src/benchmark/semantic-eval.js";
import { ResponseCache } from "../src/cache/cache.js";
import { DEFAULT_SEMANTIC_THRESHOLD, HashingEmbedder } from "../src/cache/embeddings.js";
import { MemoryStore } from "../src/store/store.js";

const dataset = JSON.parse(readFileSync("eval/semantic-pairs.json", "utf8")) as { pairs: LabeledPair[] };
const published = JSON.parse(readFileSync("eval/results/semantic-cache.json", "utf8")) as {
  pairs: number;
  atDefault: { truePositives: number; falsePositives: number; falseNegatives: number; trueNegatives: number };
  scores: Array<{ id: string; score: number }>;
};

describe("avaliacao do cache semantico", () => {
  it("calcula precisao, recall e F1 a partir da matriz de confusao", () => {
    const scored: ScoredPair[] = [
      { id: "1", kind: "igual", same: true, a: "", b: "", score: 0.9 },
      { id: "2", kind: "igual", same: true, a: "", b: "", score: 0.5 },
      { id: "3", kind: "diferente", same: false, a: "", b: "", score: 0.95 },
      { id: "4", kind: "diferente", same: false, a: "", b: "", score: 0.1 },
    ];
    const result = evaluateAt(scored, 0.8);
    expect(result).toMatchObject({ truePositives: 1, falsePositives: 1, falseNegatives: 1, trueNegatives: 1 });
    expect(result.precision).toBe(0.5);
    expect(result.recall).toBe(0.5);
    expect(result.f1).toBe(0.5);
    expect(result.byKind).toEqual({
      igual: { total: 2, hits: 1, wrong: 1 },
      diferente: { total: 2, hits: 1, wrong: 1 },
    });
  });

  it("devolve null em vez de dividir por zero", () => {
    const result = evaluateAt([{ id: "1", kind: "x", same: false, a: "", b: "", score: 0.1 }], 0.8);
    expect(result.precision).toBeNull();
    expect(result.recall).toBeNull();
    expect(result.f1).toBeNull();
  });

  it("tem ids unicos e as duas classes no conjunto rotulado", () => {
    expect(new Set(dataset.pairs.map((pair) => pair.id)).size).toBe(dataset.pairs.length);
    expect(dataset.pairs.some((pair) => pair.same)).toBe(true);
    expect(dataset.pairs.some((pair) => !pair.same)).toBe(true);
  });

  it("reproduz os numeros publicados em eval/results/semantic-cache.json", () => {
    const scored = scorePairs(dataset.pairs, new HashingEmbedder());
    const result = evaluateAt(scored, DEFAULT_SEMANTIC_THRESHOLD);
    expect(scored).toHaveLength(published.pairs);
    expect({
      truePositives: result.truePositives,
      falsePositives: result.falsePositives,
      falseNegatives: result.falseNegatives,
      trueNegatives: result.trueNegatives,
    }).toEqual({
      truePositives: published.atDefault.truePositives,
      falsePositives: published.atDefault.falsePositives,
      falseNegatives: published.atDefault.falseNegatives,
      trueNegatives: published.atDefault.trueNegatives,
    });
    for (const [index, pair] of scored.entries()) {
      expect(published.scores[index]?.id).toBe(pair.id);
      expect(pair.score).toBeCloseTo(published.scores[index]?.score ?? Number.NaN, 4);
    }
  });

  it("o cache de verdade toma a mesma decisao que a avaliacao", async () => {
    const embedder = new HashingEmbedder();
    const scored = scorePairs(dataset.pairs, embedder);
    const model = {
      id: "mock",
      provider: "mock",
      upstreamModel: "mock-1",
      inputPerMillion: 0,
      outputPerMillion: 0,
      fallbacks: [],
      description: "",
    };
    for (const pair of scored) {
      const cache = new ResponseCache(new MemoryStore(), embedder, 60, DEFAULT_SEMANTIC_THRESHOLD, 10);
      const base = {
        tenantId: "t",
        modelId: "mock",
        temperature: 0,
        maxTokens: 16,
        allowExact: false,
        allowSemantic: true,
      };
      await cache.save({ ...base, messages: [{ role: "user", content: pair.a }] }, model, {
        content: pair.a,
        finishReason: "stop",
        promptTokens: 1,
        completionTokens: 1,
        provider: "mock",
        upstreamModel: "mock-1",
      });
      const hit = await cache.lookup({ ...base, messages: [{ role: "user", content: pair.b }] });
      expect(hit !== null, pair.id).toBe(pair.score >= DEFAULT_SEMANTIC_THRESHOLD);
    }
  });
});
