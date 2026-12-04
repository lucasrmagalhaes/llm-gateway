import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, MemoryStore } from "../src/store/store.js";

describe("store em memoria", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("grava, le e lista por prefixo", async () => {
    const store = new MemoryStore();
    await store.set("a:1", "um");
    await store.set("a:2", "dois");
    await store.set("b:1", "tres");
    expect(await store.get("a:1")).toBe("um");
    expect(await store.get("nao-existe")).toBeNull();
    expect((await store.keys("a:")).sort()).toEqual(["a:1", "a:2"]);
  });

  it("expira pelo TTL", async () => {
    vi.useFakeTimers();
    const store = new MemoryStore();
    await store.set("curta", "x", 10);
    await store.set("eterna", "y");
    vi.advanceTimersByTime(9_999);
    expect(await store.get("curta")).toBe("x");
    vi.advanceTimersByTime(1);
    expect(await store.get("curta")).toBeNull();
    expect(await store.keys("")).toEqual(["eterna"]);
  });

  it("incrementa e mantem o TTL definido no primeiro incremento", async () => {
    vi.useFakeTimers();
    const store = new MemoryStore();
    expect(await store.incrBy("n", 5, 10)).toBe(5);
    vi.advanceTimersByTime(6_000);
    expect(await store.incrBy("n", -2, 10)).toBe(3);
    vi.advanceTimersByTime(4_000);
    // O segundo incremento nao renovou o prazo: a chave expirou e a contagem recomeca.
    expect(await store.incrBy("n", 1, 10)).toBe(1);
  });

  it("esvazia ao fechar, e createStore sem URL devolve o store em memoria", async () => {
    const store = await createStore("");
    expect(store).toBeInstanceOf(MemoryStore);
    await store.set("k", "v");
    await store.close();
    expect(await store.get("k")).toBeNull();
  });
});
