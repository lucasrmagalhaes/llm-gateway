import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import OpenAI from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, DEMO_KEY } from "./helpers/app.js";

/**
 * O gateway promete ser compatível com clientes da OpenAI. Aqui o cliente é o SDK oficial,
 * apontado para o gateway local com o provedor mock. Nenhuma chamada sai da máquina.
 */
describe("compatibilidade com o SDK oficial da OpenAI", () => {
  let app: FastifyInstance;
  let client: OpenAI;

  beforeAll(async () => {
    app = await createApp({ GUARDRAIL_MODE: "off" });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    client = new OpenAI({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: DEMO_KEY, maxRetries: 0 });
  });

  afterAll(async () => {
    // O SDK mantém conexões keep-alive abertas. Sem isto o close esperaria por elas.
    app.server.closeAllConnections();
    await app.close();
  });

  it("completa um chat", async () => {
    const completion = await client.chat.completions.create({
      model: "mock",
      messages: [
        { role: "system", content: "seja breve" },
        { role: "user", content: "teste pelo sdk" },
      ],
    });
    expect(completion.object).toBe("chat.completion");
    expect(completion.choices[0]?.message).toMatchObject({ role: "assistant", content: "Mock mock-1: teste pelo sdk" });
    expect(completion.choices[0]?.finish_reason).toBe("stop");
    expect(completion.usage?.total_tokens).toBeGreaterThan(0);
  });

  it("consome o stream pedaco a pedaco", async () => {
    const stream = await client.chat.completions.create({
      model: "mock",
      stream: true,
      messages: [{ role: "user", content: "teste de streaming pelo sdk" }],
    });
    let text = "";
    let chunks = 0;
    let finishReason: string | null | undefined;
    let totalTokens: number | undefined;
    for await (const chunk of stream) {
      chunks += 1;
      text += chunk.choices[0]?.delta?.content ?? "";
      finishReason = chunk.choices[0]?.finish_reason ?? finishReason;
      totalTokens = chunk.usage?.total_tokens ?? totalTokens;
    }
    expect(text).toBe("Mock mock-1: teste de streaming pelo sdk");
    expect(chunks).toBeGreaterThan(5);
    expect(finishReason).toBe("stop");
    expect(totalTokens).toBeGreaterThan(0);
  });

  it("recebe os erros nas classes de erro do SDK", async () => {
    await expect(
      client.chat.completions.create({ model: "nao-existe", messages: [{ role: "user", content: "oi" }] }),
    ).rejects.toMatchObject({ status: 400, code: "unknown_model" });
    await expect(
      client.chat.completions.create({ model: "nao-existe", messages: [{ role: "user", content: "oi" }] }),
    ).rejects.toBeInstanceOf(OpenAI.BadRequestError);

    const intruder = new OpenAI({ baseURL: client.baseURL, apiKey: "sk-errada", maxRetries: 0 });
    await expect(
      intruder.chat.completions.create({ model: "mock", messages: [{ role: "user", content: "oi" }] }),
    ).rejects.toBeInstanceOf(OpenAI.AuthenticationError);
  });

  it("lista os modelos", async () => {
    const models = await client.models.list();
    expect(models.data.map((model) => model.id)).toEqual(expect.arrayContaining(["mock", "auto", "gpt-4o-mini"]));
  });
});
