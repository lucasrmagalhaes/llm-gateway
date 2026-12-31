import { DEFAULT_CATALOG } from "../../src/catalog.js";
import { createAnthropicProvider } from "../../src/providers/anthropic.js";
import type { CatalogModel, ToolChoice } from "../../src/types.js";
import type { AdapterFixture, FakeReply, SentMessage, SentRequest } from "./adapter-contract.js";
import { sseData } from "./app.js";

export type Json = Record<string, unknown>;

export const model = DEFAULT_CATALOG.find((entry) => entry.id === "claude-haiku-5-5") as CatalogModel;
export const create: AdapterFixture["create"] = (fetchImpl) => createAnthropicProvider({ apiKey: "falsa", fetchImpl });

function stopReason(reply: FakeReply): string {
  if (reply.finish === "length") return "max_tokens";
  if (reply.finish === "content_filter") return "refusal";
  return reply.toolCalls ? "tool_use" : "end_turn";
}

/** Quadro com a linha `event:`, como na documentação. O tipo se repete dentro dos dados. */
const frame = (type: string, data: Json = {}) => `event: ${type}\n${sseData({ type, ...data })}`;

export function toolFrames(index: number, id: string, name: string, pieces: string[]): string[] {
  return [
    frame("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } }),
    ...pieces.map((partial_json) =>
      frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json } }),
    ),
    frame("content_block_stop", { index }),
  ];
}

export function endFrames(stop_reason: string): string[] {
  return [
    frame("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }),
    frame("message_stop"),
  ];
}

export const START = frame("message_start", {
  message: { id: "msg_1", role: "assistant", model: "upstream", content: [], usage: { input_tokens: 10 } },
});

function readMessage(raw: Json): SentMessage {
  const role = raw.role as "user" | "assistant";
  if (typeof raw.content === "string") return { role, text: raw.content };
  const blocks = raw.content as Json[];
  const ofType = (type: string) => blocks.filter((block) => block.type === type);
  const texts = ofType("text");
  const calls = ofType("tool_use");
  const results = ofType("tool_result");
  return {
    role,
    ...(texts.length > 0 && { text: texts.map((block) => block.text).join("") }),
    ...(calls.length > 0 && {
      calls: calls.map((block) => ({ id: String(block.id), name: String(block.name), arguments: block.input })),
    }),
    ...(results.length > 0 && {
      results: results.map((block) => ({ id: String(block.tool_use_id), text: String(block.content ?? "") })),
    }),
  };
}

function readToolChoice(choice: Json | undefined): ToolChoice | undefined {
  if (!choice) return undefined;
  if (choice.type === "tool") return { name: String(choice.name) };
  return choice.type === "any" ? "required" : (choice.type as ToolChoice);
}

export function readRequest(body: Json): SentRequest {
  const tools = body.tools as Array<{ name: string; description?: string; input_schema: Json }> | undefined;
  const choice = body.tool_choice as Json | undefined;
  const format = (body.output_config as { format?: { type: "json_schema"; schema: unknown } } | undefined)?.format;
  return {
    tools: tools?.map(({ input_schema, ...tool }) => ({ ...tool, parameters: input_schema })),
    toolChoice: readToolChoice(choice),
    parallelToolCalls: choice?.disable_parallel_tool_use === true ? false : undefined,
    topP: body.top_p as number | undefined,
    stop: body.stop_sequences as string[] | undefined,
    seed: body.seed as number | undefined,
    responseFormat: format,
    messages: (body.messages as Json[]).map(readMessage),
  };
}

export const anthropicFixture: AdapterFixture = {
  name: "anthropic",
  model,
  create,
  rejects: ["response_format json_object"],
  ignores: ["top_p", "seed"],

  reply: (reply) => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "upstream",
    content: [
      ...(reply.text ? [{ type: "text", text: reply.text }] : []),
      ...(reply.toolCalls ?? []).map((call) => ({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: JSON.parse(call.arguments ?? "{}"),
      })),
    ],
    stop_reason: stopReason(reply),
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  }),

  stream: (reply) => {
    const frames = [START];
    let index = 0;
    if (reply.text) {
      frames.push(
        frame("content_block_start", { index, content_block: { type: "text", text: "" } }),
        frame("ping"),
        frame("content_block_delta", { index, delta: { type: "text_delta", text: reply.text } }),
        frame("content_block_stop", { index }),
      );
      index++;
    }
    for (const call of reply.toolCalls ?? []) {
      // Nos exemplos oficiais, o primeiro fragmento é vazio.
      const pieces = call.arguments === null ? [] : ["", ...(call.arguments.match(/[\s\S]{1,5}/g) ?? [])];
      frames.push(...toolFrames(index++, call.id, call.name, pieces));
    }
    return reply.finish === "cut" ? frames : [...frames, ...endFrames(stopReason(reply))];
  },

  streamError: (message) => frame("error", { error: { type: "overloaded_error", message } }),
  readRequest,
};
