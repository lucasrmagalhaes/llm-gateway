import { createHash } from "node:crypto";
import { ProviderError } from "../errors.js";
import type {
  CatalogModel,
  ChatMessage,
  CompletionResult,
  Provider,
  ProviderCall,
  RequestedOptions,
  StreamCall,
  StreamEvent,
  ToolCall,
} from "../types.js";
import { estimatePromptTokens, outputChars } from "../util/tokens.js";
import { asRecord } from "./http.js";
import { finishWithTools, outputTokens } from "./sse.js";
import { firstRejected, ignoredSampling } from "./support.js";

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function mockContent(model: string, messages: ChatMessage[]): string {
  if (model === "mock-fail") {
    throw new ProviderError("Falha simulada do provedor mock.", {
      retryable: true,
      tripCircuit: true,
      statusCode: 503,
      provider: "mock",
    });
  }
  const userText = messages
    .filter((message) => message.role !== "system" && message.content)
    .map((message) => message.content)
    .join(" ");
  return `Mock ${model}: ${userText.slice(0, 240)}`;
}

/** Um valor que satisfaz o tipo pedido no schema. Texto recebe a pergunta, para o eco ficar visível. */
function mockValue(schema: Record<string, unknown>, question: string): unknown {
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const values: Record<string, unknown> = { integer: 1, number: 1, boolean: true, array: [], object: {} };
  return values[String(schema.type)] ?? question.slice(0, 80);
}

/**
 * Chama a ferramenta pedida em tool_choice, ou a primeira da lista, uma vez por pergunta.
 * Depois do resultado, responde com texto. Assim dá para exercitar o ciclo inteiro sem chave.
 */
function mockToolCalls(call: ProviderCall): ToolCall[] {
  const last = call.messages.at(-1);
  if (!call.tools || call.toolChoice === "none" || last?.role !== "user") return [];
  const wanted = typeof call.toolChoice === "object" ? call.toolChoice.name : call.tools[0]?.name;
  const tool = call.tools.find((candidate) => candidate.name === wanted);
  if (!tool) return [];
  const properties = asRecord(tool.parameters?.properties);
  const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required.map(String) : [];
  const args = Object.fromEntries(required.map((key) => [key, mockValue(asRecord(properties[key]), last.content)]));
  // O id sai do pedido, para a resposta ser sempre a mesma.
  const id = createHash("sha256").update(JSON.stringify(call.messages)).digest("hex").slice(0, 24);
  return [{ id: `call_${id}`, name: tool.name, arguments: JSON.stringify(args) }];
}

function mockReply(call: ProviderCall): { content: string; toolCalls: ToolCall[]; completionTokens: number } {
  const echo = mockContent(call.model, call.messages);
  const toolCalls = mockToolCalls(call);
  const content = toolCalls.length > 0 ? "" : echo;
  return {
    content,
    toolCalls,
    completionTokens: outputTokens(undefined, outputChars(content, toolCalls)).completionTokens,
  };
}

/** A resposta é sempre a mesma, então amostragem não tem efeito a perder. Formato e parada teriam. */
function unsupported(_model: CatalogModel, options: RequestedOptions): string | null {
  return firstRejected([
    ["stop", options.stop !== undefined],
    ["response_format", options.responseFormat !== undefined],
  ]);
}

/** Provedor local e determinístico: ecoa o prompt depois de uma latência fixa. */
export function createMockProvider(latencyMs: number): Provider {
  return {
    name: "mock",
    isConfigured: () => true,
    unsupported,
    ignored: (model, requested) => ignoredSampling(model, requested),
    async complete(call: ProviderCall): Promise<CompletionResult> {
      await sleep(latencyMs);
      const { content, toolCalls, completionTokens } = mockReply(call);
      return {
        content,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        finishReason: finishWithTools("stop", toolCalls.length > 0),
        promptTokens: estimatePromptTokens(call.messages, call.tools),
        completionTokens,
        provider: "mock",
        upstreamModel: call.model,
      };
    },
    /** No streaming, a latência é o tempo até o primeiro pedaço. Cada palavra sai num pedaço. */
    async *stream(call: StreamCall): AsyncGenerator<StreamEvent> {
      await sleep(latencyMs);
      const { content, toolCalls, completionTokens } = mockReply(call);
      for (const piece of content.match(/\s*\S+/g) ?? []) {
        if (call.signal?.aborted) return;
        yield { type: "delta", text: piece };
      }
      for (const [index, { id, name, arguments: args }] of toolCalls.entries()) {
        yield { type: "tool_start", index, id, name };
        yield { type: "tool_arguments", index, text: args };
      }
      yield {
        type: "done",
        finishReason: finishWithTools("stop", toolCalls.length > 0),
        promptTokens: estimatePromptTokens(call.messages, call.tools),
        completionTokens,
        upstreamModel: call.model,
      };
    },
  };
}
