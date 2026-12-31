export interface Store {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec?: number): Promise<void>;
  incrBy(key: string, amount: number, ttlSec?: number): Promise<number>;
  keys(prefix: string): Promise<string[]>;
  close(): Promise<void>;
}

interface MemoryEntry {
  value: string;
  expiresAt?: number;
}

/** Uns 32 MB de texto simples, ou o dobro com caracteres fora do Latin-1. */
const MAX_VALUE_CHARS = 32_000_000;

/**
 * Os valores gravados com `set` (cache e estado das chamadas) têm um limite de espaço: quando ele enche, saem os
 * mais antigos, vencidos ou não. Perder um deles só custa uma chamada a mais ou o raciocínio de uma etapa. Os
 * contadores de `incrBy` são a cota dos clientes e nunca saem antes do prazo.
 */
export class MemoryStore implements Store {
  private readonly data = new Map<string, MemoryEntry>();
  /** Tamanho de cada valor gravado com `set`, do mais antigo ao mais novo. */
  private readonly sizes = new Map<string, number>();
  private usedChars = 0;

  constructor(private readonly maxValueChars = MAX_VALUE_CHARS) {}

  private remove(key: string): void {
    this.usedChars -= this.sizes.get(key) ?? 0;
    this.sizes.delete(key);
    this.data.delete(key);
  }

  async get(key: string): Promise<string | null> {
    const entry = this.data.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.remove(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSec?: number): Promise<void> {
    this.remove(key);
    const size = key.length + value.length;
    if (size > this.maxValueChars) return;
    for (const oldest of this.sizes.keys()) {
      if (this.usedChars + size <= this.maxValueChars) break;
      this.remove(oldest);
    }
    this.sizes.set(key, size);
    this.usedChars += size;
    this.data.set(key, {
      value,
      expiresAt: ttlSec ? Date.now() + ttlSec * 1000 : undefined,
    });
  }

  async incrBy(key: string, amount: number, ttlSec?: number): Promise<number> {
    const current = Number((await this.get(key)) ?? "0");
    const next = current + amount;
    const existing = this.data.get(key);
    const expiresAt = existing?.expiresAt ?? (ttlSec ? Date.now() + ttlSec * 1000 : undefined);
    this.data.set(key, { value: String(next), expiresAt });
    return next;
  }

  async keys(prefix: string): Promise<string[]> {
    const now = Date.now();
    const found: string[] = [];
    for (const [key, entry] of this.data) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.remove(key);
        continue;
      }
      if (key.startsWith(prefix)) found.push(key);
    }
    return found;
  }

  async close(): Promise<void> {
    this.data.clear();
    this.sizes.clear();
    this.usedChars = 0;
  }
}

export async function createStore(redisUrl: string): Promise<Store> {
  if (!redisUrl) return new MemoryStore();
  const { RedisStore } = await import("./redis-store.js");
  const store = new RedisStore(redisUrl);
  await store.connect();
  return store;
}
