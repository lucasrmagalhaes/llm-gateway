import { ProviderError } from "../errors.js";
import type { CompletionResult, Provider, ProviderCall } from "../types.js";
import { estimatePromptTokens } from "../util/tokens.js";

export function createMockProvider(latencyMs: number): Provider {
  return {
    name: "mock",
    isConfigured: () => true,
    async complete(call: ProviderCall): Promise<CompletionResult> {
      if (latencyMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
      }
      if (call.model === "mock-fail") {
        throw new ProviderError("Falha simulada do provedor mock.", {
          retryable: true,
          tripCircuit: true,
          statusCode: 503,
          provider: "mock",
        });
      }
      const userText = call.messages
        .filter((message) => message.role !== "system")
        .map((message) => message.content)
        .join(" ");
      const content = `Mock ${call.model}: ${userText.slice(0, 240)}`;
      const promptTokens = estimatePromptTokens(call.messages);
      const completionTokens = Math.max(1, Math.ceil(content.length / 4));
      return {
        content,
        finishReason: "stop",
        promptTokens,
        completionTokens,
        provider: "mock",
        upstreamModel: call.model,
      };
    },
  };
}
