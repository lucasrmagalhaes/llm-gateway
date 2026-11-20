import { createHash, randomUUID } from "node:crypto";
import type { Store } from "../store/store.js";
import type { CatalogModel, ChatMessage, CompletionResult } from "../types.js";
import { cosine, type Embedder } from "./embeddings.js";

export interface CacheLookup {
  modelId: string;
  temperature: number;
  maxTokens: number;
  messages: ChatMessage[];
  allowExact: boolean;
  allowSemantic: boolean;
}

export interface CacheHit {
  kind: "exact" | "semantic";
  score?: number;
  stored: CachedCompletion;
}

export interface CachedCompletion {
  content: string;
  finishReason: "stop" | "length";
  promptTokens: number;
  completionTokens: number;
  provider: string;
  upstreamModel: string;
  modelId: string;
  inputPerMillion: number;
  outputPerMillion: number;
}

interface SemanticEntry extends CachedCompletion {
  id: string;
  temperature: number;
  maxTokens: number;
  embedding: number[];
  expiresAt: number;
}

const EXACT_PREFIX = "exact:";
const SEM_PREFIX = "sem:";

function scope(input: CacheLookup): string {
  return JSON.stringify({
    model: input.modelId,
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    messages: input.messages.map((message) => ({ role: message.role, content: message.content })),
  });
}

export function exactCacheKey(input: CacheLookup): string {
  return EXACT_PREFIX + createHash("sha256").update(scope(input)).digest("hex");
}

export class ResponseCache {
  private semantic: SemanticEntry[] = [];

  constructor(
    private readonly store: Store,
    private readonly embedder: Embedder,
    private readonly ttlSeconds: number,
    private readonly threshold: number,
    private readonly maxEntries: number,
  ) {}

  async load(): Promise<void> {
    const keys = await this.store.keys(SEM_PREFIX);
    const loaded: SemanticEntry[] = [];
    for (const key of keys) {
      const raw = await this.store.get(key);
      if (!raw) continue;
      try {
        const entry = JSON.parse(raw) as SemanticEntry;
        if (entry.expiresAt > Date.now()) loaded.push(entry);
      } catch {
        // entrada corrompida nao entra no indice
      }
    }
    loaded.sort((a, b) => a.expiresAt - b.expiresAt);
    this.semantic = loaded.slice(-this.maxEntries);
  }

  async lookup(input: CacheLookup): Promise<CacheHit | null> {
    if (input.allowExact) {
      const raw = await this.store.get(exactCacheKey(input));
      if (raw) {
        try {
          const stored = JSON.parse(raw) as CachedCompletion;
          return { kind: "exact", stored };
        } catch {
          // segue para o semantico
        }
      }
    }

    if (!input.allowSemantic) return null;
    const query = this.embedder.embed(input.messages.map((message) => message.content).join("\n"));
    const now = Date.now();
    let best: { entry: SemanticEntry; score: number } | null = null;
    for (const entry of this.semantic) {
      if (entry.expiresAt <= now) continue;
      if (entry.modelId !== input.modelId) continue;
      if (entry.temperature !== input.temperature || entry.maxTokens !== input.maxTokens) continue;
      const score = cosine(query, Float32Array.from(entry.embedding));
      if (score < this.threshold) continue;
      if (!best || score > best.score) best = { entry, score };
    }
    if (!best) return null;
    return { kind: "semantic", score: best.score, stored: best.entry };
  }

  async save(input: CacheLookup, model: CatalogModel, result: CompletionResult): Promise<void> {
    const stored: CachedCompletion = {
      content: result.content,
      finishReason: result.finishReason,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      provider: result.provider,
      upstreamModel: result.upstreamModel,
      modelId: model.id,
      inputPerMillion: model.inputPerMillion,
      outputPerMillion: model.outputPerMillion,
    };
    if (input.allowExact) {
      await this.store.set(exactCacheKey(input), JSON.stringify(stored), this.ttlSeconds);
    }
    if (!input.allowSemantic) return;

    const embedding = this.embedder.embed(input.messages.map((message) => message.content).join("\n"));
    const entry: SemanticEntry = {
      ...stored,
      id: randomUUID(),
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      embedding: Array.from(embedding),
      expiresAt: Date.now() + this.ttlSeconds * 1000,
    };
    this.semantic.push(entry);
    if (this.semantic.length > this.maxEntries) {
      this.semantic.splice(0, this.semantic.length - this.maxEntries);
    }
    await this.store.set(SEM_PREFIX + entry.id, JSON.stringify(entry), this.ttlSeconds);
  }
}
