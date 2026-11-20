import { Redis } from "ioredis";
import type { Store } from "./store.js";

export class RedisStore implements Store {
  private readonly redis: Redis;

  constructor(url: string) {
    this.redis = new Redis(url, {
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
      lazyConnect: true,
    });
  }

  async connect(): Promise<void> {
    await this.redis.connect();
  }

  async get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSec?: number): Promise<void> {
    if (ttlSec && ttlSec > 0) {
      await this.redis.set(key, value, "EX", ttlSec);
      return;
    }
    await this.redis.set(key, value);
  }

  async incrBy(key: string, amount: number, ttlSec?: number): Promise<number> {
    const next = await this.redis.incrby(key, amount);
    if (ttlSec && ttlSec > 0) {
      await this.redis.expire(key, ttlSec, "NX");
    }
    return Number(next);
  }

  async keys(prefix: string): Promise<string[]> {
    const found: string[] = [];
    let cursor = "0";
    do {
      const [next, batch] = await this.redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 200);
      cursor = next;
      found.push(...batch);
    } while (cursor !== "0");
    return found;
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
