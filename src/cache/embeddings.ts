export const DEFAULT_SEMANTIC_THRESHOLD = 0.82;

export interface Embedder {
  readonly dimensions: number;
  embed(text: string): Float32Array;
}

const STOP = new Set([
  "a",
  "o",
  "os",
  "as",
  "de",
  "da",
  "do",
  "das",
  "dos",
  "e",
  "em",
  "um",
  "uma",
  "uns",
  "umas",
  "para",
  "pra",
  "com",
  "que",
  "na",
  "no",
  "nas",
  "nos",
  "se",
  "por",
  "ao",
  "aos",
  "como",
  "ou",
  "the",
  "an",
  "of",
  "to",
  "and",
  "in",
  "on",
  "for",
  "is",
  "what",
]);

export function tokenize(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
  return normalized
    .split(/[^a-z0-9]+/u)
    .filter((token) => (token.length > 1 || /\d/.test(token)) && !STOP.has(token));
}

function hashTerm(term: string): number {
  let hash = 2166136261;
  for (let i = 0; i < term.length; i += 1) {
    hash ^= term.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Embedder local por hashing de unigramas e bigramas.
 * Nao chama rede e nao usa modelo neural. Reconhece paraphrases que compartilham vocabulario,
 * como mudanca de ordem das palavras. A interface Embedder permite trocar por um embedder neural.
 */
export class HashingEmbedder implements Embedder {
  readonly dimensions: number;

  constructor(dimensions = 384) {
    this.dimensions = dimensions;
  }

  embed(text: string): Float32Array {
    const vector = new Float32Array(this.dimensions);
    const tokens = tokenize(text);
    if (tokens.length === 0) return vector;

    const add = (term: string, weight: number) => {
      const hash = hashTerm(term);
      const index = hash % this.dimensions;
      const sign = (hash & 1) === 0 ? 1 : -1;
      const current = vector[index] ?? 0;
      vector[index] = current + sign * weight;
    };

    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const [term, count] of counts) add(term, 2 * (1 + Math.log(count)));

    for (let i = 0; i < tokens.length - 1; i += 1) {
      add(`${tokens[i]}_${tokens[i + 1]}`, 1);
    }

    let norm = 0;
    for (const value of vector) norm += value * value;
    norm = Math.sqrt(norm);
    if (norm === 0) return vector;
    for (let i = 0; i < vector.length; i += 1) {
      const value = vector[i] ?? 0;
      vector[i] = value / norm;
    }
    return vector;
  }
}

export function cosine(left: Float32Array, right: Float32Array): number {
  const length = Math.min(left.length, right.length);
  let score = 0;
  for (let i = 0; i < length; i += 1) score += (left[i] ?? 0) * (right[i] ?? 0);
  return score;
}
