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

  it("limita o espaco dos valores, apagando os mais antigos, e nunca apaga um contador", async () => {
    const store = new MemoryStore(100);
    await store.incrBy("spend:ana", 7, 60);
    for (let i = 0; i < 50; i += 1) await store.set(`v:${i % 10}${i}`, "x".repeat(20), 60);
    const kept = await store.keys("v:");
    // Cada item ocupa 25 caracteres no maximo, contando a chave.
    expect(kept).toEqual(["v:646", "v:747", "v:848", "v:949"]);
    expect(await store.get("spend:ana")).toBe("7");

    // Regravar a mesma chave libera o espaco do valor anterior.
    for (let i = 0; i < 10; i += 1) await store.set("v:949", "y".repeat(20), 60);
    expect(await store.keys("v:")).toEqual(kept);

    // Um valor maior que o limite nao entra nem expulsa os outros.
    await store.set("v:enorme", "x".repeat(200), 60);
    expect(await store.get("v:enorme")).toBeNull();
    expect(await store.keys("v:")).toEqual(kept);
  });

  it("devolve o espaco do que venceu", async () => {
    vi.useFakeTimers();
    const store = new MemoryStore(100);
    await store.set("antiga", "x".repeat(60), 1);
    vi.advanceTimersByTime(1_000);
    expect(await store.get("antiga")).toBeNull();
    await store.set("a", "x".repeat(49), 60);
    await store.set("b", "x".repeat(49), 60);
    expect(await store.keys("")).toEqual(["a", "b"]);
  });

  it("esvazia ao fechar, e createStore sem URL devolve o store em memoria", async () => {
    const store = await createStore("");
    expect(store).toBeInstanceOf(MemoryStore);
    await store.set("k", "v");
    await store.close();
    expect(await store.get("k")).toBeNull();
  });
});
