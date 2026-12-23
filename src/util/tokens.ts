import type { ChatMessage, ToolCall } from "../types.js";

/** Estimativa grosseira, 4 caracteres por token, usada so para reservar orcamento. */
export function estimatePromptTokens(messages: ChatMessage[]): number {
  const chars = messages.reduce((sum, message) => sum + message.content.length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

/** Sem contagem do provedor, estima 4 caracteres por token também na saída, contando as chamadas de ferramenta. */
export function estimateOutputTokens(content: string, toolCalls: ToolCall[] = []): number {
  const chars = toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, content.length);
  return Math.max(1, Math.ceil(chars / 4));
}
