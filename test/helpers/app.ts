import type { FastifyInstance } from "fastify";
import { type BuildOptions, buildApp } from "../../src/app.js";
import type { FetchImpl } from "../../src/providers/http.js";

export const DEMO_KEY = "sk-demo-lucas";

const baseEnv = {
  LOG_LEVEL: "silent",
  MOCK_LATENCY_MS: "0",
  NODE_ENV: "test",
  GATEWAY_PUBLIC_STATS: "true",
};

export async function createApp(
  env: Record<string, string> = {},
  options: Omit<BuildOptions, "env"> = {},
): Promise<FastifyInstance> {
  return buildApp({ ...options, env: { ...baseEnv, ...env } });
}

export async function postChat(
  app: FastifyInstance,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  key = DEMO_KEY,
) {
  return app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: { authorization: `Bearer ${key}`, ...headers },
    payload: body,
  });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export type UpstreamName = "openai" | "anthropic" | "gemini" | "groq" | "langfuse";

export interface UpstreamCall {
  upstream: UpstreamName;
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

type Handler = (call: UpstreamCall) => Response | Promise<Response>;

function upstreamOf(url: string): UpstreamName {
  if (url.includes("api.openai.com")) return "openai";
  if (url.includes("api.anthropic.com")) return "anthropic";
  if (url.includes("generativelanguage.googleapis.com")) return "gemini";
  if (url.includes("api.groq.com")) return "groq";
  if (url.includes("langfuse")) return "langfuse";
  throw new Error(`Chamada de rede inesperada no teste: ${url}`);
}

/**
 * Substitui o fetch por respostas programadas, uma função por provedor.
 * Qualquer host fora da lista derruba o teste, então nenhuma chamada real escapa.
 */
export function fakeUpstreams(handlers: Partial<Record<UpstreamName, Handler>>): {
  fetchImpl: FetchImpl;
  calls: UpstreamCall[];
} {
  const calls: UpstreamCall[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = String(input);
    const upstream = upstreamOf(url);
    const call: UpstreamCall = {
      upstream,
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    calls.push(call);
    const handler = handlers[upstream];
    if (!handler) throw new Error(`Sem resposta programada para ${upstream}.`);
    return handler(call);
  };
  return { fetchImpl, calls };
}

export function openAiReply(content: string, usage = { prompt_tokens: 10, completion_tokens: 5 }): Response {
  return jsonResponse({ model: "upstream", choices: [{ message: { content }, finish_reason: "stop" }], usage });
}

export function geminiReply(content: string, usage = { promptTokenCount: 10, candidatesTokenCount: 5 }): Response {
  return jsonResponse({
    candidates: [{ content: { parts: [{ text: content }] }, finishReason: "STOP" }],
    usageMetadata: usage,
  });
}

export function upstreamError(status: number, message = "erro do provedor"): Response {
  return jsonResponse({ error: { message } }, status);
}
