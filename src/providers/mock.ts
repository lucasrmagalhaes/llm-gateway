import { ProviderError } from "../errors.js";
import type { ChatMessage, CompletionResult, Provider, ProviderCall, StreamCall, StreamEvent } from "../types.js";
import { estimatePromptTokens } from "../util/tokens.js";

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
    .filter((message) => message.role !== "system")
    .map((message) => message.content)
    .join(" ");
  return `Mock ${model}: ${userText.slice(0, 240)}`;
}

/** Provedor local e determinístico: ecoa o prompt depois de uma latência fixa. */
export function createMockProvider(latencyMs: number): Provider {
  return {
    name: "mock",
    isConfigured: () => true,
    unsupported: () => null,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      await sleep(latencyMs);
      const content = mockContent(call.model, call.messages);
      return {
        content,
        finishReason: "stop",
        promptTokens: estimatePromptTokens(call.messages),
        completionTokens: Math.max(1, Math.ceil(content.length / 4)),
        provider: "mock",
        upstreamModel: call.model,
      };
    },
    /** No streaming, a latência é o tempo até o primeiro pedaço. Cada palavra sai num pedaço. */
    async *stream(call: StreamCall): AsyncGenerator<StreamEvent> {
      await sleep(latencyMs);
      const content = mockContent(call.model, call.messages);
      for (const piece of content.match(/\s*\S+/g) ?? []) {
        if (call.signal?.aborted) return;
        yield { type: "delta", text: piece };
      }
      yield {
        type: "done",
        finishReason: "stop",
        promptTokens: estimatePromptTokens(call.messages),
        completionTokens: Math.max(1, Math.ceil(content.length / 4)),
        upstreamModel: call.model,
      };
    },
  };
}
