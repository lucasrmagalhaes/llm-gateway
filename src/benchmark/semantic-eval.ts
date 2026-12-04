import { cosine, type Embedder } from "../cache/embeddings.js";

/** Par rotulado à mão. `same` diz se a resposta guardada para `a` serve para `b`. */
export interface LabeledPair {
  id: string;
  kind: string;
  same: boolean;
  a: string;
  b: string;
}

export interface ScoredPair extends LabeledPair {
  score: number;
}

export interface KindResult {
  total: number;
  /** Pares em que o cache serviria a resposta guardada. */
  hits: number;
  /** Pares em que essa decisão está errada: acerto indevido ou paráfrase perdida. */
  wrong: number;
}

export interface ThresholdResult {
  threshold: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  /** Dos acertos de cache, quantos entregaram a resposta certa. Null sem nenhum acerto. */
  precision: number | null;
  /** Das perguntas equivalentes, quantas o cache reconheceu. */
  recall: number | null;
  f1: number | null;
  byKind: Record<string, KindResult>;
}

export function scorePairs(pairs: readonly LabeledPair[], embedder: Embedder): ScoredPair[] {
  return pairs.map((pair) => ({ ...pair, score: cosine(embedder.embed(pair.a), embedder.embed(pair.b)) }));
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

export function evaluateAt(scored: readonly ScoredPair[], threshold: number): ThresholdResult {
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;
  const byKind: Record<string, KindResult> = {};
  for (const pair of scored) {
    const hit = pair.score >= threshold;
    let kind = byKind[pair.kind];
    if (!kind) {
      kind = { total: 0, hits: 0, wrong: 0 };
      byKind[pair.kind] = kind;
    }
    kind.total += 1;
    if (hit) kind.hits += 1;
    if (hit !== pair.same) kind.wrong += 1;
    if (hit && pair.same) truePositives += 1;
    else if (hit) falsePositives += 1;
    else if (pair.same) falseNegatives += 1;
    else trueNegatives += 1;
  }
  const precision = ratio(truePositives, truePositives + falsePositives);
  const recall = ratio(truePositives, truePositives + falseNegatives);
  const f1 =
    precision === null || recall === null || precision + recall === 0
      ? null
      : (2 * precision * recall) / (precision + recall);
  return { threshold, truePositives, falsePositives, falseNegatives, trueNegatives, precision, recall, f1, byKind };
}

export function sweep(scored: readonly ScoredPair[], thresholds: readonly number[]): ThresholdResult[] {
  return thresholds.map((threshold) => evaluateAt(scored, threshold));
}
