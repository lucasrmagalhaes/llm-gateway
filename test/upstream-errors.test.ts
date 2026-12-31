import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApp,
  fakeUpstreams,
  jsonResponse,
  parseStream,
  postChat,
  sseData,
  sseResponse,
  upstreamError,
} from "./helpers/app.js";

// Um provedor pode repetir na mensagem um trecho do pedido ou da chave dele.
const LEAK = "Incorrect API key provided: sk-proj-inventada0000000000. Prompt: fale com ana@example.com";
const chat = { model: "gpt-6-luna", messages: [{ role: "user", content: "oi" }] };
const NO_FALLBACK = { "x-gateway-fallback": "off" };

describe("mensagem de erro do provedor", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function start(openai: () => Response, env: Record<string, string> = {}) {
    const lines: string[] = [];
    const app = await createApp(
      { OPENAI_API_KEY: "a", LOG_LEVEL: "warn", ...env },
      {
        fetchImpl: fakeUpstreams({ openai }).fetchImpl,
        logStream: { write: (line: string) => void lines.push(line) },
      },
    );
    apps.push(app);
    return { app, logged: () => lines.map((line) => JSON.parse(line)).filter((entry) => entry.provider) };
  }

  it.each<[number, number, string, string]>([
    [400, 400, "upstream_rejected", "O provedor openai recusou o pedido (HTTP 400)."],
    [422, 400, "upstream_rejected", "O provedor openai recusou o pedido (HTTP 422)."],
    [
      401,
      503,
      "providers_unavailable",
      "Nenhum provedor atendeu o pedido. Ultimo erro: Provedor openai respondeu HTTP 401.",
    ],
    [
      500,
      503,
      "providers_unavailable",
      "Nenhum provedor atendeu o pedido. Ultimo erro: Provedor openai respondeu HTTP 500.",
    ],
  ])(
    "HTTP %s vira %s sem o texto do provedor, que fica no log ja redigido",
    async (upstream, status, code, message) => {
      for (const mode of ["redact", "off"]) {
        const { app, logged } = await start(() => upstreamError(upstream, LEAK), { GUARDRAIL_MODE: mode });
        for (const stream of [false, true]) {
          const response = await postChat(app, { ...chat, stream }, { ...NO_FALLBACK, "x-request-id": `r-${stream}` });
          expect(response.statusCode).toBe(status);
          expect(response.json().error).toMatchObject({ code, message });
        }
        expect(logged()).toHaveLength(2);
        expect(logged()[1]).toMatchObject({
          reqId: "r-true",
          provider: "openai",
          model: "gpt-6-luna",
          errorType: String(upstream),
          detail: "Incorrect API key provided: [segredo]. Prompt: fale com [email]",
        });
      }
    },
  );

  it("erro no meio do stream tambem fica so no log", async () => {
    const { app, logged } = await start(() =>
      sseResponse([sseData({ choices: [{ delta: { content: "comeco" } }] }), sseData({ error: { message: LEAK } })]),
    );
    const response = await postChat(app, { ...chat, stream: true });
    expect(parseStream(response.body).error).toEqual({
      message: "O provedor openai interrompeu o stream.",
      type: "api_error",
      code: "upstream_stream_error",
    });
    expect(response.body).not.toMatch(/Incorrect|sk-proj|ana@/);
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({ errorType: "stream_error", detail: expect.stringContaining("[segredo]") });
  });

  it("limita o tamanho do detalhe no log e aceita uma mensagem que nao e texto", async () => {
    const long = await start(() => upstreamError(400, "palavra ".repeat(5_000)));
    await postChat(long.app, chat);
    expect(long.logged()[0].detail.length).toBeLessThanOrEqual(500);

    const strange = await start(() => jsonResponse({ error: { message: { interno: LEAK } } }, 400));
    const response = await postChat(strange.app, chat);
    expect(response.json().error.message).toBe("O provedor openai recusou o pedido (HTTP 400).");
  });
});
