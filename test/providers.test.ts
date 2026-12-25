import { describe, expect, it } from "vitest";
import { createAnthropicProvider } from "../src/providers/anthropic.js";
import { createGeminiProvider } from "../src/providers/gemini.js";
import { createGroqProvider } from "../src/providers/groq.js";
import type { FetchImpl } from "../src/providers/http.js";
import { createOpenAIProvider } from "../src/providers/openai.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("provedores", () => {
  const messages = [
    { role: "system" as const, content: "seja breve" },
    { role: "user" as const, content: "diga oi" },
  ];

  it("monta o pedido da OpenAI e le o uso", async () => {
    let captured: { url: string; authorization?: string; body?: { model?: string; messages?: unknown } } = { url: "" };
    const fetchImpl: FetchImpl = async (url, init) => {
      captured = {
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization") ?? undefined,
        body: JSON.parse(String(init?.body)) as { model?: string; messages?: unknown },
      };
      return jsonResponse({
        model: "gpt-6-luna",
        choices: [{ message: { content: "oi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 6, completion_tokens: 1, total_tokens: 7 },
      });
    };
    const provider = createOpenAIProvider({
      apiKey: "sk-openai",
      baseUrl: "https://api.openai.com/v1/",
      fetchImpl,
    });
    const result = await provider.complete({
      model: "gpt-6-luna",
      messages,
      temperature: 0,
      maxTokens: 16,
      timeoutMs: 1000,
    });
    expect(captured.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(captured.authorization).toBe("Bearer sk-openai");
    expect(captured.body?.model).toBe("gpt-6-luna");
    expect(result).toMatchObject({ content: "oi", promptTokens: 6, completionTokens: 1, provider: "openai" });
  });

  it("chama a Groq no formato da OpenAI", async () => {
    let url = "";
    const fetchImpl: FetchImpl = async (input) => {
      url = String(input);
      return jsonResponse({
        model: "openai/gpt-oss-120b",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      });
    };
    const provider = createGroqProvider({ apiKey: "gsk", baseUrl: "https://api.groq.com/openai/v1", fetchImpl });
    const result = await provider.complete({
      model: "openai/gpt-oss-120b",
      messages,
      temperature: 0.2,
      maxTokens: 8,
      timeoutMs: 1000,
    });
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(result.provider).toBe("groq");
    expect(result.content).toBe("ok");
  });

  it("chama a Anthropic com o cabecalho de versao", async () => {
    let headers = new Headers();
    let body: { system?: string; messages?: Array<{ role: string }> } = {};
    const fetchImpl: FetchImpl = async (_url, init) => {
      headers = new Headers(init?.headers);
      body = JSON.parse(String(init?.body)) as { system?: string; messages?: Array<{ role: string }> };
      return jsonResponse({
        model: "claude-sonnet-5-6",
        content: [{ type: "text", text: "resposta" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 9, output_tokens: 4 },
      });
    };
    const provider = createAnthropicProvider({ apiKey: "sk-ant", fetchImpl });
    const result = await provider.complete({
      model: "claude-sonnet-5-6",
      messages,
      temperature: 0,
      maxTokens: 20,
      timeoutMs: 1000,
    });
    expect(headers.get("x-api-key")).toBe("sk-ant");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(body.system).toBe("seja breve");
    expect(body.messages?.[0]?.role).toBe("user");
    expect(result).toMatchObject({ content: "resposta", promptTokens: 9, completionTokens: 4, provider: "anthropic" });
  });

  it("chama o Gemini com a chave no cabecalho, fora da URL, e le usageMetadata", async () => {
    let url = "";
    let headers = new Headers();
    const fetchImpl: FetchImpl = async (input, init) => {
      url = String(input);
      headers = new Headers(init?.headers);
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: "gemini ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
      });
    };
    const provider = createGeminiProvider({ apiKey: "gem-key", fetchImpl });
    const result = await provider.complete({
      model: "gemini-3.5-flash-lite",
      messages,
      temperature: 0,
      maxTokens: 12,
      timeoutMs: 1000,
    });
    expect(url).toContain("/models/gemini-3.5-flash-lite:generateContent");
    expect(url).not.toContain("gem-key");
    expect(headers.get("x-goog-api-key")).toBe("gem-key");
    expect(result).toMatchObject({ content: "gemini ok", promptTokens: 5, completionTokens: 2, provider: "gemini" });
  });

  it("sem o uso do provedor, estima os tokens de saida e marca a estimativa", async () => {
    const call = { model: "m", messages, temperature: 0, maxTokens: 8, timeoutMs: 1000 };
    // Doze caracteres, sem o campo de uso: 3 tokens pela regra de 4 caracteres por token.
    const providers = [
      createOpenAIProvider({
        apiKey: "sk",
        baseUrl: "https://api.openai.com/v1",
        fetchImpl: async () => jsonResponse({ choices: [{ message: { content: "doze letras!" } }] }),
      }),
      createAnthropicProvider({
        apiKey: "sk",
        fetchImpl: async () => jsonResponse({ content: [{ type: "text", text: "doze letras!" }] }),
      }),
      createGeminiProvider({
        apiKey: "sk",
        fetchImpl: async () => jsonResponse({ candidates: [{ content: { parts: [{ text: "doze letras!" }] } }] }),
      }),
    ];
    for (const provider of providers) {
      const result = await provider.complete(call);
      expect(result).toMatchObject({ completionTokens: 3, completionTokensEstimated: true });
    }
    // Com o uso informado, não há marca.
    const reported = createOpenAIProvider({
      apiKey: "sk",
      baseUrl: "https://api.openai.com/v1",
      fetchImpl: async () =>
        jsonResponse({ choices: [{ message: { content: "doze letras!" } }], usage: { completion_tokens: 4 } }),
    });
    const result = await reported.complete(call);
    expect(result.completionTokens).toBe(4);
    expect(result.completionTokensEstimated).toBeUndefined();
  });

  it("trata HTTP 503 como falha que abre o disjuntor", async () => {
    const fetchImpl: FetchImpl = async () => jsonResponse({ error: { message: "indisponivel" } }, 503);
    const provider = createOpenAIProvider({ apiKey: "sk", baseUrl: "https://api.openai.com/v1", fetchImpl });
    await expect(
      provider.complete({ model: "gpt-6-luna", messages, temperature: 0, maxTokens: 8, timeoutMs: 1000 }),
    ).rejects.toMatchObject({ retryable: true, tripCircuit: true, statusCode: 503 });
  });
});
