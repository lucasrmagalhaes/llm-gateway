import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildLangfuseBatch, sendLangfuse } from "../src/observability/langfuse.js";
import { startTracing, withSpan } from "../src/observability/otel.js";
import { createApp, fakeUpstreams, jsonResponse, postChat } from "./helpers/app.js";

const langfuseEnv = { LANGFUSE_PUBLIC_KEY: "pk-teste", LANGFUSE_SECRET_KEY: "sk-teste" };

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("langfuse", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("nao coloca o texto do pedido no lote quando o conteudo fica de fora", () => {
    const batch = buildLangfuseBatch({
      traceId: "t1",
      generationId: "g1",
      now: "2026-11-20T00:00:00.000Z",
      userId: "lucas",
      model: "mock",
      provider: "mock",
      cache: "miss",
      latencyMs: 12,
      promptTokens: 4,
      completionTokens: 8,
      costUsd: 0.0001,
    });
    expect(batch).toHaveLength(2);
    expect(batch[0]?.body.input).toBeUndefined();
    expect(batch[1]?.body.usage).toMatchObject({ promptTokens: 4, completionTokens: 8, totalTokens: 12 });
  });

  it("nao chama a rede sem as duas chaves e acusa resposta de erro", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({}, 500) });
    const base = { baseUrl: "https://langfuse.exemplo/", batch: [], fetchImpl: upstreams.fetchImpl };
    await sendLangfuse({ ...base, publicKey: "", secretKey: "sk" });
    expect(upstreams.calls).toHaveLength(0);
    await expect(sendLangfuse({ ...base, publicKey: "pk", secretKey: "sk" })).rejects.toThrow(/500/);
    expect(upstreams.calls[0]?.url).toBe("https://langfuse.exemplo/api/public/ingestion");
  });

  it("envia o trace com autenticacao basica e sem o texto por padrao", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({ successes: [] }, 207) });
    const app = await createApp(langfuseEnv, { fetchImpl: upstreams.fetchImpl });
    apps.push(app);
    await postChat(app, { model: "mock", messages: [{ role: "user", content: "texto reservado do cliente" }] });
    await flush();

    expect(upstreams.calls).toHaveLength(1);
    const call = upstreams.calls[0];
    expect(call?.headers.get("authorization")).toBe(`Basic ${Buffer.from("pk-teste:sk-teste").toString("base64")}`);
    const sent = JSON.stringify(call?.body);
    expect(sent).not.toContain("texto reservado");
    expect(sent).toContain('"userId":"lucas"');
    expect(sent).toContain('"cache":"miss"');
  });

  it("inclui o texto so com LANGFUSE_SEND_CONTENT=true, ja redigido pelos guardrails", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({}, 207) });
    const app = await createApp({ ...langfuseEnv, LANGFUSE_SEND_CONTENT: "true" }, { fetchImpl: upstreams.fetchImpl });
    apps.push(app);
    await postChat(app, { model: "mock", messages: [{ role: "user", content: "meu email e ana@example.com" }] });
    await flush();
    const sent = JSON.stringify(upstreams.calls[0]?.body);
    expect(sent).toContain("meu email e [email]");
    expect(sent).not.toContain("ana@example.com");
  });

  it("uma falha do Langfuse nao derruba o pedido", async () => {
    const upstreams = fakeUpstreams({ langfuse: () => jsonResponse({}, 500) });
    const app = await createApp(langfuseEnv, { fetchImpl: upstreams.fetchImpl });
    apps.push(app);
    const response = await postChat(app, { model: "mock", messages: [{ role: "user", content: "oi" }] });
    await flush();
    expect(response.statusCode).toBe(200);
    expect(upstreams.calls).toHaveLength(1);
  });
});

describe("tracing", () => {
  it("devolve o resultado da funcao e repassa o erro", async () => {
    expect(await withSpan("teste", { chave: "valor" }, async () => 42)).toBe(42);
    await expect(
      withSpan("teste", {}, async () => {
        throw new Error("falhou");
      }),
    ).rejects.toThrow("falhou");
    await expect(
      withSpan("teste", {}, async () => {
        throw "texto";
      }),
    ).rejects.toBe("texto");
  });

  it("nao liga a exportacao sem endpoint", async () => {
    const tracing = await startTracing("llm-gateway", "");
    await expect(tracing.shutdown()).resolves.toBeUndefined();
  });
});
