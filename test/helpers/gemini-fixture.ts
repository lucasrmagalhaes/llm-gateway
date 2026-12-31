import { DEFAULT_CATALOG } from "../../src/catalog.js";
import { createGeminiProvider } from "../../src/providers/gemini.js";
import type { CatalogModel, ToolChoice } from "../../src/types.js";
import type { AdapterFixture, FakeReply, FakeToolCall, SentMessage, SentRequest } from "./adapter-contract.js";
import { sseData } from "./app.js";

export type Json = Record<string, unknown>;

interface Part {
  text?: string;
  functionCall?: { id: string; name: string; args: unknown };
  functionResponse?: { id: string; name: string; response: { output: string } };
  thoughtSignature?: string;
}

export interface Body {
  contents: Array<{ role: string; parts: Part[] }>;
  tools?: Array<{
    functionDeclarations: Array<{ name: string; description: string; parametersJsonSchema?: Json }>;
  }>;
  toolConfig?: { functionCallingConfig: { mode: string; allowedFunctionNames?: string[] } };
  generationConfig: {
    topP?: number;
    stopSequences?: string[];
    seed?: number;
    responseMimeType?: string;
    responseFormat?: { text: { mimeType: string; schema: unknown } };
  };
}

const FINISH = { natural: "STOP", length: "MAX_TOKENS", content_filter: "SAFETY", cut: undefined };
const USAGE = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 };

function callPart(call: FakeToolCall): Json {
  const args = call.arguments === null ? {} : { args: JSON.parse(call.arguments) };
  return { functionCall: { id: call.id, name: call.name, ...args } };
}

/** Um GenerateContentResponse. No stream, cada quadro é um deles. */
export function response(parts: Json[], extra: Json = {}): Json {
  return { candidates: [{ content: { role: "model", parts }, index: 0, ...extra }], usageMetadata: USAGE };
}

function partsOf(reply: FakeReply): Json[] {
  return [...(reply.text ? [{ text: reply.text }] : []), ...(reply.toolCalls ?? []).map(callPart)];
}

function readMessage({ role, parts }: Body["contents"][number]): SentMessage {
  const texts = parts.flatMap((part) => (part.text === undefined ? [] : [part.text]));
  const calls = parts.flatMap(({ functionCall: call }) =>
    call ? [{ id: call.id, name: call.name, arguments: call.args }] : [],
  );
  const results = parts.flatMap(({ functionResponse: result }) =>
    result ? [{ id: result.id, text: result.response.output }] : [],
  );
  return {
    role: role === "model" ? "assistant" : "user",
    ...(texts.length > 0 && { text: texts.join("") }),
    ...(calls.length > 0 && { calls }),
    ...(results.length > 0 && { results }),
  };
}

function readToolChoice(config: { mode: string; allowedFunctionNames?: string[] }): ToolChoice {
  const [name] = config.allowedFunctionNames ?? [];
  if (name) return { name };
  if (config.mode === "ANY") return "required";
  return config.mode === "NONE" ? "none" : "auto";
}

function readRequest(raw: Json): SentRequest {
  const body = raw as unknown as Body;
  const config = body.generationConfig;
  const request: SentRequest = {
    tools: body.tools?.[0]?.functionDeclarations.map(({ parametersJsonSchema, ...tool }) => ({
      ...tool,
      ...(parametersJsonSchema && { parameters: parametersJsonSchema }),
    })),
    toolChoice: body.toolConfig && readToolChoice(body.toolConfig.functionCallingConfig),
    topP: config.topP,
    stop: config.stopSequences,
    seed: config.seed,
    messages: body.contents.map(readMessage),
  };
  if (config.responseMimeType === "application/json") request.responseFormat = { type: "json_object" };
  if (config.responseFormat?.text.mimeType === "APPLICATION_JSON") {
    request.responseFormat = { type: "json_schema", schema: config.responseFormat.text.schema };
  }
  return request;
}

export const model = DEFAULT_CATALOG.find((entry) => entry.id === "gemini-3.5-flash-lite") as CatalogModel;
export const create: AdapterFixture["create"] = (fetchImpl) => createGeminiProvider({ apiKey: "falsa", fetchImpl });

export const geminiFixture: AdapterFixture = {
  name: "gemini",
  model,
  create,
  reply: (reply) => response(partsOf(reply), { finishReason: FINISH[reply.finish ?? "natural"] }),
  // A API não parte os argumentos: cada chamada chega inteira numa parte.
  stream: (reply) => [
    ...partsOf(reply).map((part) => sseData(response([part]))),
    sseData(response([{ text: "" }], { finishReason: FINISH[reply.finish ?? "natural"] })),
  ],
  streamError: (message) => sseData({ error: { code: 503, message, status: "UNAVAILABLE" } }),
  readRequest,
  rejects: ["parallel_tool_calls false"],
  ignores: ["top_p"],
};
