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

/** Prefixo das chaves com o estado das chamadas de uma conversa aberta. A memória as guarda por mais tempo. */
export const STATE_PREFIX = "toolstate:";

/** Tamanho de cada valor, do mais antigo ao mais novo, e a soma deles. */
class ValueGroup {
  readonly sizes = new Map<string, number>();
  chars = 0;

  add(key: string, size: number): void {
    this.sizes.set(key, size);
    this.chars += size;
  }

  remove(key: string): void {
    this.chars -= this.sizes.get(key) ?? 0;
    this.sizes.delete(key);
  }
}

/**
 * Os valores gravados com `set` dividem um limite de espaço. Quando ele enche, saem primeiro os vencidos, depois o
 * cache, do mais antigo ao mais novo, e por último o estado das chamadas. Perder uma resposta do cache custa uma
 * chamada a mais. Perder o estado tira da conversa o raciocínio de uma etapa, então ele só sai para dar lugar a
 * outro estado. Os contadores de `incrBy` são a cota dos clientes e nunca saem antes do prazo.
 */
export class MemoryStore implements Store {
  private readonly data = new Map<string, MemoryEntry>();
  private readonly cache = new ValueGroup();
  private readonly state = new ValueGroup();

  constructor(private readonly maxValueChars = MAX_VALUE_CHARS) {}

  private remove(key: string): void {
    this.cache.remove(key);
    this.state.remove(key);
    this.data.delete(key);
  }

  /** Os mais antigos de um grupo, enquanto `drop` mandar tirar. */
  private evict(group: ValueGroup, drop: (key: string) => boolean): void {
    for (const oldest of group.sizes.keys()) {
      if (!drop(oldest)) return;
      this.remove(oldest);
    }
  }

  private isExpired(key: string): boolean {
    const expiresAt = this.data.get(key)?.expiresAt;
    return expiresAt !== undefined && expiresAt <= Date.now();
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
    const group = key.startsWith(STATE_PREFIX) ? this.state : this.cache;
    // Em cada grupo o prazo é quase sempre o mesmo, então os vencidos estão no começo.
    for (const values of [this.state, this.cache]) this.evict(values, (oldest) => this.isExpired(oldest));
    if (size + (group === this.cache ? this.state.chars : 0) > this.maxValueChars) return;
    const isFull = () => this.cache.chars + this.state.chars + size > this.maxValueChars;
    this.evict(this.cache, isFull);
    this.evict(this.state, isFull);
    group.add(key, size);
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
    for (const group of [this.cache, this.state]) this.evict(group, () => true);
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
