import { createHash, randomUUID } from "node:crypto";
import type { Store } from "../store/store.js";
import type {
  CatalogModel,
  ChatMessage,
  CompletionResult,
  FinishReason,
  GenerationOptions,
  ToolCall,
} from "../types.js";
import { cosine, type Embedder } from "./embeddings.js";

export interface CacheLookup {
  /** Identificador da chave de API. Entradas de um cliente nunca atendem outro. */
  tenantId: string;
  modelId: string;
  temperature: number;
  maxTokens: number;
  messages: ChatMessage[];
  /** Ferramentas, formato e amostragem. Um pedido que difere em qualquer um deles é outro pedido. */
  options?: GenerationOptions;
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
  /** Com a assinatura do Gemini, que precisa voltar ao store quando a entrada é servida. */
  toolCalls?: ToolCall[];
  finishReason: FinishReason;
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
  /** Hash do cliente, do modelo, dos parâmetros e de tudo que vem antes da última pergunta. */
  contextHash: string;
  embedding: Float32Array;
  expiresAt: number;
}

type StoredSemanticEntry = Omit<SemanticEntry, "embedding"> & { embedding: number[] };

const EXACT_PREFIX = "exact:";
const SEM_PREFIX = "sem:";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function scope(input: CacheLookup, messages: ChatMessage[]): string {
  return JSON.stringify({
    tenant: input.tenantId,
    model: input.modelId,
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    messages: messages.map((message) => ({
      role: message.role,
      content: message.content,
      toolCallId: message.toolCallId,
      toolCalls: message.toolCalls?.map(({ id, name, arguments: args }) => [id, name, args]),
    })),
    options: input.options,
  });
}

export function exactCacheKey(input: CacheLookup): string {
  return EXACT_PREFIX + sha256(scope(input, input.messages));
}

/**
 * Separa o pedido em contexto e pergunta para o cache semântico.
 * A semelhança só é medida na última mensagem do usuário. O resto (cliente, modelo, parâmetros,
 * system prompt e histórico) precisa ser idêntico, e por isso entra num hash.
 * Devolve null quando a conversa não termina numa mensagem do usuário.
 */
export function semanticScope(input: CacheLookup): { contextHash: string; question: string } | null {
  const last = input.messages.at(-1);
  if (last?.role !== "user") return null;
  return {
    contextHash: sha256(scope(input, input.messages.slice(0, -1))),
    question: last.content,
  };
}

function parseSemanticEntry(raw: string): SemanticEntry | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredSemanticEntry>;
    if (typeof parsed.id !== "string" || typeof parsed.contextHash !== "string") return null;
    if (typeof parsed.expiresAt !== "number" || !Array.isArray(parsed.embedding)) return null;
    return { ...(parsed as StoredSemanticEntry), embedding: Float32Array.from(parsed.embedding) };
  } catch {
    return null;
  }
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
    const now = Date.now();
    const loaded: SemanticEntry[] = [];
    for (const key of keys) {
      const raw = await this.store.get(key);
      if (!raw) continue;
      // Entrada corrompida ou de um formato antigo não entra no índice.
      const entry = parseSemanticEntry(raw);
      if (entry && entry.expiresAt > now) loaded.push(entry);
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
    const target = semanticScope(input);
    if (!target) return null;
    const query = this.embedder.embed(target.question);
    const now = Date.now();
    let best: { entry: SemanticEntry; score: number } | null = null;
    for (const entry of this.semantic) {
      if (entry.contextHash !== target.contextHash || entry.expiresAt <= now) continue;
      const score = cosine(query, entry.embedding);
      if (score < this.threshold) continue;
      if (!best || score > best.score) best = { entry, score };
    }
    if (!best) return null;
    return { kind: "semantic", score: best.score, stored: best.entry };
  }

  async save(input: CacheLookup, model: CatalogModel, result: CompletionResult): Promise<void> {
    const stored: CachedCompletion = {
      content: result.content,
      toolCalls: result.toolCalls,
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
    const target = semanticScope(input);
    if (!target) return;

    const now = Date.now();
    const entry: SemanticEntry = {
      ...stored,
      id: randomUUID(),
      contextHash: target.contextHash,
      embedding: this.embedder.embed(target.question),
      expiresAt: now + this.ttlSeconds * 1000,
    };
    this.semantic = this.semantic.filter((item) => item.expiresAt > now);
    this.semantic.push(entry);
    if (this.semantic.length > this.maxEntries) {
      this.semantic.splice(0, this.semantic.length - this.maxEntries);
    }
    const serialized: StoredSemanticEntry = { ...entry, embedding: Array.from(entry.embedding) };
    await this.store.set(SEM_PREFIX + entry.id, JSON.stringify(serialized), this.ttlSeconds);
  }
}
