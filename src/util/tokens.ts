import type { ChatMessage } from "../types.js";

/** Estimativa grosseira, 4 caracteres por token, usada so para reservar orcamento. */
export function estimatePromptTokens(messages: ChatMessage[]): number {
  const chars = messages.reduce((sum, message) => sum + message.content.length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}
