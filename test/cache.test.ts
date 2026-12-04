import { describe, expect, it } from "vitest";
import { type CacheLookup, exactCacheKey, ResponseCache, semanticScope } from "../src/cache/cache.js";
import { HashingEmbedder } from "../src/cache/embeddings.js";
import { MemoryStore } from "../src/store/store.js";
import type { CatalogModel, ChatMessage, CompletionResult } from "../src/types.js";

const model: CatalogModel = {
  id: "mock",
  provider: "mock",
  upstreamModel: "mock-1",
  inputPerMillion: 0.5,
  outputPerMillion: 1.5,
  fallbacks: [],
  description: "teste",
};

function result(content: string): CompletionResult {
  return {
    content,
    finishReason: "stop",
    promptTokens: 10,
    completionTokens: 5,
    provider: "mock",
    upstreamModel: "mock-1",
  };
}

function lookup(messages: ChatMessage[], overrides: Partial<CacheLookup> = {}): CacheLookup {
  return {
    tenantId: "cliente-a",
    modelId: "mock",
    temperature: 0,
    maxTokens: 64,
    messages,
    allowExact: true,
    allowSemantic: true,
    ...overrides,
  };
}

function user(content: string): ChatMessage {
  return { role: "user", content };
}

function createCache(store = new MemoryStore(), ttlSeconds = 60, maxEntries = 100): ResponseCache {
  return new ResponseCache(store, new HashingEmbedder(), ttlSeconds, 0.82, maxEntries);
}

describe("cache de respostas", () => {
  it("separa a chave exata por cliente, modelo e parametros", () => {
    const base = lookup([user("oi")]);
    expect(exactCacheKey(base)).toBe(exactCacheKey(lookup([user("oi")])));
    expect(exactCacheKey(base)).not.toBe(exactCacheKey(lookup([user("oi")], { tenantId: "cliente-b" })));
    expect(exactCacheKey(base)).not.toBe(exactCacheKey(lookup([user("oi")], { modelId: "gpt-4o-mini" })));
    expect(exactCacheKey(base)).not.toBe(exactCacheKey(lookup([user("oi")], { temperature: 0.7 })));
    expect(exactCacheKey(base)).not.toBe(exactCacheKey(lookup([user("oi")], { maxTokens: 65 })));
  });

  it("nao entrega a um cliente a resposta gravada por outro", async () => {
    const cache = createCache();
    const question = [user("qual o saldo do contrato 42")];
    await cache.save(lookup(question), model, result("resposta do cliente a"));

    expect((await cache.lookup(lookup(question)))?.kind).toBe("exact");
    expect(await cache.lookup(lookup(question, { tenantId: "cliente-b" }))).toBeNull();
    // Nem pela via semantica, com a pergunta reordenada.
    expect(await cache.lookup(lookup([user("do contrato 42 qual o saldo")], { tenantId: "cliente-b" }))).toBeNull();
  });

  it("acerta a paraphrase pela via semantica e devolve o score", async () => {
    const cache = createCache();
    await cache.save(lookup([user("como o cache semantico reduz custo de llm")]), model, result("guardada"));
    const hit = await cache.lookup(lookup([user("como reduz custo de llm o cache semantico")]));
    expect(hit?.kind).toBe("semantic");
    expect(hit?.score).toBeGreaterThanOrEqual(0.82);
    expect(hit?.stored.content).toBe("guardada");
  });

  it("so compara a ultima pergunta e exige o mesmo contexto", async () => {
    const cache = createCache();
    const system: ChatMessage = {
      role: "system",
      content: "voce e um assistente de suporte muito detalhista ".repeat(20),
    };
    await cache.save(lookup([system, user("como cancelo minha assinatura")]), model, result("cancelamento"));

    // O system prompt longo em comum nao aproxima perguntas diferentes.
    expect(await cache.lookup(lookup([system, user("qual o horario de atendimento")]))).toBeNull();
    // A mesma pergunta com outro system prompt nao reaproveita a resposta.
    const other: ChatMessage = { role: "system", content: "responda sempre em ingles" };
    expect(await cache.lookup(lookup([other, user("minha assinatura como cancelo")]))).toBeNull();
    // Mesmo contexto e paraphrase: acerto.
    expect((await cache.lookup(lookup([system, user("minha assinatura como cancelo")])))?.kind).toBe("semantic");
  });

  it("nao usa o semantico quando a conversa nao termina no usuario", async () => {
    const messages: ChatMessage[] = [user("oi"), { role: "assistant", content: "ola" }];
    expect(semanticScope(lookup(messages))).toBeNull();
    const cache = createCache();
    await cache.save(lookup(messages, { allowExact: false }), model, result("x"));
    expect(await cache.lookup(lookup(messages, { allowExact: false }))).toBeNull();
  });

  it("respeita allowExact e allowSemantic", async () => {
    const cache = createCache();
    const question = [user("o painel mostra tokens de entrada e de saida")];
    await cache.save(lookup(question, { allowSemantic: false }), model, result("so exato"));
    expect(await cache.lookup(lookup([user("tokens de entrada e de saida o painel mostra")]))).toBeNull();
    expect(await cache.lookup(lookup(question, { allowExact: false }))).toBeNull();
    expect((await cache.lookup(lookup(question)))?.kind).toBe("exact");
  });

  it("recarrega o indice semantico do store e ignora entrada invalida", async () => {
    const store = new MemoryStore();
    const first = createCache(store);
    await first.save(lookup([user("redis guarda a cota compartilhada entre processos")]), model, result("persistida"));
    await store.set("sem:lixo", "{nao e json", 60);
    await store.set(
      "sem:antiga",
      JSON.stringify({ id: "antiga", embedding: [1, 2], expiresAt: Date.now() + 60_000 }),
      60,
    );

    const second = createCache(store);
    await second.load();
    const hit = await second.lookup(
      lookup([user("entre processos redis guarda a cota compartilhada")], { allowExact: false }),
    );
    expect(hit?.kind).toBe("semantic");
    expect(hit?.stored.content).toBe("persistida");
  });

  it("descarta as entradas mais antigas quando passa do limite", async () => {
    const cache = createCache(new MemoryStore(), 60, 2);
    const prompts = [
      "receita de pao de queijo mineiro",
      "qual e a capital do brasil",
      "qual o placar do jogo de ontem",
    ];
    for (const prompt of prompts) {
      await cache.save(lookup([user(prompt)], { allowExact: false }), model, result(prompt));
    }
    expect(await cache.lookup(lookup([user(prompts[0] ?? "")], { allowExact: false }))).toBeNull();
    expect((await cache.lookup(lookup([user(prompts[2] ?? "")], { allowExact: false })))?.stored.content).toBe(
      prompts[2],
    );
  });
});
