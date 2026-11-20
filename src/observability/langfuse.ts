import type { ChatMessage } from "../types.js";
import type { FetchImpl } from "../providers/http.js";

export interface LangfuseEvent {
  id: string;
  type: "trace-create" | "generation-create";
  timestamp: string;
  body: Record<string, unknown>;
}

export function buildLangfuseBatch(input: {
  traceId: string;
  generationId: string;
  now: string;
  userId: string;
  model: string;
  provider: string;
  cache: string;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  messages?: ChatMessage[];
  output?: string;
}): LangfuseEvent[] {
  const traceBody: Record<string, unknown> = {
    id: input.traceId,
    timestamp: input.now,
    name: "chat.completion",
    userId: input.userId,
    tags: ["llm-gateway"],
    metadata: {
      provider: input.provider,
      cache: input.cache,
      costUsd: input.costUsd,
    },
  };
  if (input.messages) traceBody.input = input.messages;
  if (input.output !== undefined) traceBody.output = input.output;

  return [
    { id: `${input.traceId}-trace`, type: "trace-create", timestamp: input.now, body: traceBody },
    {
      id: `${input.generationId}-generation`,
      type: "generation-create",
      timestamp: input.now,
      body: {
        id: input.generationId,
        traceId: input.traceId,
        name: input.provider,
        startTime: input.now,
        model: input.model,
        input: input.messages,
        output: input.output,
        usage: {
          promptTokens: input.promptTokens,
          completionTokens: input.completionTokens,
          totalTokens: input.promptTokens + input.completionTokens,
        },
        metadata: {
          provider: input.provider,
          cache: input.cache,
          latencyMs: input.latencyMs,
          costUsd: input.costUsd,
        },
      },
    },
  ];
}

export async function sendLangfuse(options: {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  batch: LangfuseEvent[];
  fetchImpl: FetchImpl;
}): Promise<void> {
  if (!options.publicKey || !options.secretKey) return;
  const token = Buffer.from(`${options.publicKey}:${options.secretKey}`).toString("base64");
  const response = await options.fetchImpl(`${options.baseUrl.replace(/\/$/, "")}/api/public/ingestion`, {
    method: "POST",
    headers: {
      authorization: `Basic ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ batch: options.batch }),
  });
  if (!response.ok) {
    throw new Error(`Langfuse respondeu HTTP ${response.status}.`);
  }
}
