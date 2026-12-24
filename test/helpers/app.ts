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

export type UpstreamName = "openai" | "anthropic" | "gemini" | "groq" | "deepseek" | "langfuse";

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
  if (url.includes("api.deepseek.com")) return "deepseek";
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

/** Resposta SSE de um provedor falso. Cada item de `chunks` vira um pedaço de rede, do jeito que foi escrito. */
export function sseResponse(
  chunks: string[],
  options: { hangAfter?: boolean; signal?: AbortSignal | null } = {},
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!options.hangAfter) {
        controller.close();
        return;
      }
      // Fica aberto, como um provedor que parou de responder, até a chamada ser abortada.
      options.signal?.addEventListener("abort", () => {
        controller.error(Object.assign(new Error("abortado"), { name: "AbortError" }));
      });
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export function sseData(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Stream da OpenAI com um delta por texto e o uso no último pedaço. */
export function openAiSse(texts: string[], usage = { prompt_tokens: 10, completion_tokens: 5 }): string[] {
  return [
    sseData({ model: "upstream", choices: [{ delta: { role: "assistant", content: "" } }] }),
    ...texts.map((content) => sseData({ model: "upstream", choices: [{ delta: { content } }] })),
    sseData({ model: "upstream", choices: [{ delta: {}, finish_reason: "stop" }] }),
    sseData({ model: "upstream", choices: [], usage }),
    "data: [DONE]\n\n",
  ];
}

export interface ParsedStream {
  frames: Array<Record<string, unknown>>;
  content: string;
  done: boolean;
  last: Record<string, unknown> | undefined;
  /** Campos do último pedaço, já com tipo, para as asserções numéricas. */
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;
  gateway: { cost_usd: number; [key: string]: unknown } | undefined;
  error: Record<string, unknown> | undefined;
}

/** Lê o corpo SSE devolvido pelo gateway. */
export function parseStream(body: string): ParsedStream {
  const datas = body
    .split("\n\n")
    .filter((block) => block.startsWith("data: "))
    .map((block) => block.slice("data: ".length));
  const frames = datas.filter((data) => data !== "[DONE]").map((data) => JSON.parse(data) as Record<string, unknown>);
  const chunks = frames.filter((frame) => frame.object === "chat.completion.chunk");
  const content = chunks
    .map((frame) => (frame.choices as Array<{ delta: { content?: string } }>)[0]?.delta.content ?? "")
    .join("");
  const error = frames.find((frame) => frame.error !== undefined)?.error as Record<string, unknown> | undefined;
  const last = chunks.at(-1);
  return {
    frames,
    content,
    done: datas.at(-1) === "[DONE]",
    last,
    usage: last?.usage as ParsedStream["usage"],
    gateway: last?.gateway as ParsedStream["gateway"],
    error,
  };
}
