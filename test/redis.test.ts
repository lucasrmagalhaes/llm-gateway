import { afterAll, describe, expect, it } from "vitest";
import { RedisStore } from "../src/store/redis-store.js";

const redisUrl = process.env.REDIS_URL;

describe.skipIf(!redisUrl)("Redis", () => {
  const store = new RedisStore(redisUrl ?? "redis://127.0.0.1:6379");
  const prefix = `llm-gateway-test:${Date.now()}:`;

  afterAll(async () => {
    if (redisUrl) await store.close();
  });

  it("grava, incrementa e lista por prefixo", async () => {
    await store.connect();
    await store.set(`${prefix}exato`, JSON.stringify({ ok: true }), 30);
    expect(await store.get(`${prefix}exato`)).toContain("ok");
    expect(await store.incrBy(`${prefix}cota`, 5, 30)).toBe(5);
    expect(await store.incrBy(`${prefix}cota`, 2, 30)).toBe(7);
    const keys = await store.keys(prefix);
    expect(keys).toEqual(expect.arrayContaining([`${prefix}exato`, `${prefix}cota`]));
  });
});
