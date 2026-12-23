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

/** Sem contagem do provedor, estima 4 caracteres por token também na saída, contando as chamadas de ferramenta. */
export function estimateOutputTokens(content: string, toolCalls: ToolCall[] = []): number {
  const chars = toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, content.length);
  return Math.max(1, Math.ceil(chars / 4));
}
