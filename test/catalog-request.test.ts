import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog.js";
import { createAnthropicProvider, hasAlwaysOnThinking } from "../src/providers/anthropic.js";
import { createDeepSeekProvider } from "../src/providers/deepseek.js";
import { createGeminiProvider } from "../src/providers/gemini.js";
import { createGroqProvider } from "../src/providers/groq.js";
import type { FetchImpl } from "../src/providers/http.js";
import { createOpenAIProvider } from "../src/providers/openai.js";
import { BreakerRegistry } from "../src/routing/circuit-breaker.js";
import { completeWithFallback } from "../src/routing/router.js";
import type { Provider } from "../src/types.js";

/** Corpo que o gateway manda ao provedor para cada modelo do catálogo padrão. */
async function bodyFor(modelId: string): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetchImpl: FetchImpl = async (_url, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        content: [
          { type: "thinking", thinking: "rascunho" },
          { type: "text", text: "ok" },
        ],
        candidates: [{ content: { parts: [{ text: "ok" }] } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const providers = new Map<string, Provider>([
    ["openai", createOpenAIProvider({ apiKey: "k", baseUrl: "https://api.openai.com/v1", fetchImpl })],
    ["anthropic", createAnthropicProvider({ apiKey: "k", fetchImpl })],
    ["gemini", createGeminiProvider({ apiKey: "k", fetchImpl })],
    ["groq", createGroqProvider({ apiKey: "k", baseUrl: "https://api.groq.com/openai/v1", fetchImpl })],
    ["deepseek", createDeepSeekProvider({ apiKey: "k", baseUrl: "https://api.deepseek.com", fetchImpl })],
  ]);
  const model = new Catalog().get(modelId);
  if (!model) throw new Error(`${modelId} fora do catalogo`);
  const routed = await completeWithFallback({
    requested: model,
    chain: [model],
    messages: [{ role: "user", content: "oi" }],
    temperature: 0,
    maxTokens: 256,
    options: {},
    requestedOptions: { stream: false },
    providers,
    breakers: new BreakerRegistry(5, 1000, Date.now),
    timeoutMs: 1000,
  });
  expect(routed.result.content).toBe("ok");
  return body;
}

describe("corpo enviado aos modelos do catalogo padrao", () => {
  it("gpt-6-luna recebe max_completion_tokens e raciocinio desligado", async () => {
    const body = await bodyFor("gpt-6-luna");
    expect(body).toMatchObject({
      model: "gpt-6-luna",
      max_completion_tokens: 256,
      reasoning_effort: "none",
      temperature: 0,
    });
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("claude-sonnet-5-6 vai com thinking adaptativo, effort low, piso de saida e sem temperature", async () => {
    const body = await bodyFor("claude-sonnet-5-6");
    expect(body).toMatchObject({
      model: "claude-sonnet-5-6",
      max_tokens: 2048,
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
    expect(body).not.toHaveProperty("top_k");
    expect(JSON.stringify(body)).not.toMatch(/disabled|between_tools|budget_tokens/);
  });

  it("nenhum modelo Anthropic 5.6 do catalogo padrao desliga o thinking", () => {
    const anthropic = new Catalog().list().filter((model) => model.provider === "anthropic");
    // O claude-haiku-5-5 e entrada legada e aceita thinking desligado. Os 5.6 nao aceitam.
    expect(anthropic.map((model) => model.id)).toEqual(["claude-sonnet-5-6", "claude-haiku-5-5"]);
    const alwaysOn = anthropic.filter((model) => hasAlwaysOnThinking(model.upstreamModel));
    expect(alwaysOn.map((model) => model.id)).toEqual(["claude-sonnet-5-6"]);
    for (const model of alwaysOn) expect(JSON.stringify(model.upstreamParams)).not.toMatch(/disabled|budget/);
  });

  it("gemini-3.5-flash-lite recebe os limites em generationConfig, sem temperature", async () => {
    const body = await bodyFor("gemini-3.5-flash-lite");
    expect(body.generationConfig).toEqual({ maxOutputTokens: 256 });
  });

  it("gpt-oss-120b vai com o id da Groq e raciocinio baixo", async () => {
    const body = await bodyFor("gpt-oss-120b");
    expect(body).toMatchObject({
      model: "openai/gpt-oss-120b",
      max_tokens: 256,
      reasoning_effort: "low",
      temperature: 0,
    });
  });

  it("deepseek-flash vai com thinking desligado e max_tokens", async () => {
    const body = await bodyFor("deepseek-flash");
    expect(body).toMatchObject({
      model: "deepseek-flash",
      max_tokens: 256,
      temperature: 0,
      thinking: { type: "disabled" },
    });
  });

  it("nenhum modelo aposentado volta ao catalogo padrao", () => {
    const retired = ["gpt-4o-mini", "gemini-2.0-flash", "claude-3-5-haiku-latest", "llama-3.3-70b-versatile"];
    const upstream = new Catalog().list().map((model) => model.upstreamModel);
    expect(upstream.filter((id) => retired.includes(id))).toEqual([]);
  });
});
