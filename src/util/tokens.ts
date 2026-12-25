import type { ChatMessage, ToolCall, ToolDefinition } from "../types.js";

/** Estimativa grosseira, 4 caracteres por token, usada so para reservar orcamento. Ferramentas tambem sao cobradas. */
export function estimatePromptTokens(messages: ChatMessage[], tools?: ToolDefinition[]): number {
  let chars = tools ? JSON.stringify(tools).length : 0;
  for (const message of messages) {
    chars += message.content.length;
    for (const call of message.toolCalls ?? []) chars += call.name.length + call.arguments.length;
  }
  return Math.max(1, Math.ceil(chars / 4));
}

/** Tamanho da resposta para a estimativa de tokens de saída, contando as chamadas de ferramenta. */
export function outputChars(content: string, toolCalls: ToolCall[] = []): number {
  return toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, content.length);
}
