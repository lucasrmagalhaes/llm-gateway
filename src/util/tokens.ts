import type { ChatMessage, ToolCall } from "../types.js";

/** Estimativa grosseira, 4 caracteres por token, usada so para reservar orcamento. */
export function estimatePromptTokens(messages: ChatMessage[]): number {
  const chars = messages.reduce((sum, message) => sum + message.content.length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

/** Tamanho da resposta para a estimativa de tokens de saída, contando as chamadas de ferramenta. */
export function outputChars(content: string, toolCalls: ToolCall[] = []): number {
  return toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, content.length);
}
