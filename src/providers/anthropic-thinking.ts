import { createHash } from "node:crypto";
import type { ProviderState, ToolCall } from "../types.js";
import { asRecord, safeJson } from "./http.js";

type Block = Record<string, unknown>;

/** Do corpo do pedido, só o que a Anthropic confere quando um bloco de raciocínio volta. */
interface Prefix {
  system?: unknown;
  tools?: unknown;
  messages: Array<{ role: string; content: unknown }>;
}

function isThinking(block: Block): boolean {
  return block.type === "thinking" || block.type === "redacted_thinking";
}

/**
 * Recoloca os blocos de raciocínio guardados com as chamadas e devolve a impressão digital do pedido.
 *
 * O Claude espera o raciocínio de volta com o resultado da ferramenta. Mas os modelos 5.6 respondem 400 se
 * `system`, `tools` ou uma mensagem anterior mudou desde que o bloco foi escrito. Cada bloco fica guardado
 * com a impressão digital do que o precedia e só volta se ela for a mesma. Sem os blocos o pedido continua
 * válido, e o modelo só perde aquele raciocínio.
 */
export function restoreThinking(body: Prefix, saved: Map<unknown, string>): string {
  const hash = createHash("sha256").update(JSON.stringify([body.system, body.tools]));
  for (const message of body.messages) {
    const state = asRecord(safeJson(saved.get(message) ?? "{}"));
    // Os blocos entram na impressão digital: se um ficou de fora, os seguintes também ficam.
    if (state.prefix === hash.copy().digest("hex") && Array.isArray(state.blocks) && Array.isArray(message.content)) {
      message.content = [...state.blocks, ...message.content];
    }
    hash.update(JSON.stringify(message));
  }
  return hash.digest("hex");
}

/** O estado que acompanha a primeira chamada da resposta. Ausente quando o modelo não raciocinou. */
export function thinkingState(prefix: string, content: Block[]): ProviderState | undefined {
  const blocks = content.filter(isThinking);
  return blocks.length > 0 ? { provider: "anthropic", value: JSON.stringify({ prefix, blocks }) } : undefined;
}

/** O raciocínio guardado com as chamadas de uma mensagem, se ele veio da Anthropic. */
export function savedThinking(calls: ToolCall[]): string | undefined {
  return calls.find((call) => call.state?.provider === "anthropic")?.state?.value;
}

/** Junta os blocos de raciocínio de um stream, que precisam voltar sem nenhuma mudança. */
export class ThinkingCollector {
  private readonly open = new Map<unknown, Block>();

  start(index: unknown, block: Block): void {
    if (isThinking(block)) this.open.set(index, { ...block });
  }

  delta(index: unknown, delta: Block): void {
    const block = this.open.get(index);
    if (!block) return;
    for (const field of ["thinking", "signature"]) {
      const piece = delta[field];
      if (typeof piece === "string") block[field] = `${block[field] ?? ""}${piece}`;
    }
  }

  blocks(): Block[] {
    return [...this.open.values()];
  }
}
