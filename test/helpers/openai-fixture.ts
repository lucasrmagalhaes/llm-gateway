import type { ToolChoice, ToolDefinition } from "../../src/types.js";
import type { AdapterFixture, FakeReply, SentMessage, SentRequest } from "./adapter-contract.js";
import { sseData } from "./app.js";

type Json = Record<string, unknown>;

function finishOf(reply: FakeReply): string {
  if (reply.finish && reply.finish !== "natural") return reply.finish;
  return reply.toolCalls ? "tool_calls" : "stop";
}

function readMessage(raw: Json): SentMessage {
  if (raw.role === "tool") {
    return { role: "tool", results: [{ id: String(raw.tool_call_id), text: String(raw.content) }] };
  }
  const calls = raw.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }> | undefined;
  return {
    role: raw.role as "user" | "assistant",
    ...(raw.content === null ? {} : { text: String(raw.content) }),
    ...(calls && {
      calls: calls.map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: lenient(call.function.arguments),
      })),
    }),
  };
}

function lenient(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Respostas e leituras no formato Chat Completions, comuns à OpenAI, à Groq e à DeepSeek. */
export const openAIFormat: Pick<AdapterFixture, "reply" | "stream" | "streamError" | "readRequest"> = {
  reply: (reply) => ({
    model: "upstream",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: reply.text ?? null,
          ...(reply.toolCalls && {
            tool_calls: reply.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments ?? "" },
            })),
          }),
        },
        finish_reason: finishOf(reply),
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }),

  // A ordem segue a gravação oficial: papel, cada chamada com id e nome, fragmentos só com index, motivo, uso.
  stream: (reply) => {
    const chunk = (delta: Json, finish_reason: string | null = null) =>
      sseData({ model: "upstream", choices: [{ index: 0, delta, finish_reason }] });
    const frames = [chunk({ role: "assistant", content: null })];
    if (reply.text) frames.push(chunk({ content: reply.text }));
    for (const [index, call] of (reply.toolCalls ?? []).entries()) {
      const start = { index, id: call.id, type: "function", function: { name: call.name, arguments: "" } };
      frames.push(chunk({ tool_calls: [start] }));
      for (const piece of call.arguments?.match(/[\s\S]{1,5}/g) ?? []) {
        frames.push(chunk({ tool_calls: [{ index, function: { arguments: piece } }] }));
      }
    }
    if (reply.finish === "cut") return frames;
    frames.push(chunk({}, finishOf(reply)));
    frames.push(sseData({ model: "upstream", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    frames.push("data: [DONE]\n\n");
    return frames;
  },

  streamError: (message) => sseData({ error: { message } }),

  readRequest: (body) => {
    const tools = body.tools as Array<{ function: ToolDefinition }> | undefined;
    const choice = body.tool_choice as string | { function: { name: string } } | undefined;
    const format = body.response_format as { type: string; json_schema?: { schema: unknown } } | undefined;
    const request: SentRequest = {
      tools: tools?.map((tool) => tool.function),
      toolChoice: (typeof choice === "object" ? { name: choice.function.name } : choice) as ToolChoice | undefined,
      parallelToolCalls: body.parallel_tool_calls as boolean | undefined,
      topP: body.top_p as number | undefined,
      stop: body.stop as string[] | undefined,
      seed: body.seed as number | undefined,
      messages: (body.messages as Json[]).filter((message) => message.role !== "system").map(readMessage),
    };
    if (format) {
      request.responseFormat = {
        type: format.type as "json_object" | "json_schema",
        ...(format.json_schema && { schema: format.json_schema.schema }),
      };
    }
    return request;
  },
};
