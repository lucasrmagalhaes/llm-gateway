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

export class MemoryStore implements Store {
  private readonly data = new Map<string, MemoryEntry>();

  async get(key: string): Promise<string | null> {
    const entry = this.data.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSec?: number): Promise<void> {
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
        this.data.delete(key);
        continue;
      }
      if (key.startsWith(prefix)) found.push(key);
    }
    return found;
  }

  async close(): Promise<void> {
    this.data.clear();
  }
}

export async function createStore(redisUrl: string): Promise<Store> {
  if (!redisUrl) return new MemoryStore();
  const { RedisStore } = await import("./redis-store.js");
  const store = new RedisStore(redisUrl);
  await store.connect();
  return store;
}
