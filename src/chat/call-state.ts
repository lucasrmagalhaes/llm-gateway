import { asRecord, safeJson } from "../providers/http.js";
import { STATE_PREFIX, type Store } from "../store/store.js";
import type { ChatMessage, ProviderState, ToolCall } from "../types.js";

/** Uma conversa com ferramenta pode esperar horas por uma aprovação humana. Depois disso ela segue sem o estado. */
const TTL_SECONDS = 24 * 60 * 60;

/**
 * Guarda o que um provedor manda com uma chamada e quer de volta com o resultado: a assinatura do Gemini e o
 * raciocínio da Anthropic. O formato da OpenAI não tem campo para isso, e o runTools do SDK oficial descarta
 * campos extras. A chave inclui o cliente: um id de chamada repetido por outro cliente não acha nada.
 */
export class CallStateStore {
  constructor(private readonly store: Store) {}

  async remember(tenantId: string, calls: ToolCall[] = []): Promise<void> {
    await Promise.all(
      calls.flatMap(({ id, state }) =>
        state ? [this.store.set(key(tenantId, id), JSON.stringify(state), TTL_SECONDS)] : [],
      ),
    );
  }

  /** Devolve as mensagens com o estado conhecido em cada chamada. */
  async recall(tenantId: string, messages: ChatMessage[]): Promise<ChatMessage[]> {
    return Promise.all(
      messages.map(async (message) => {
        if (!message.toolCalls) return message;
        const toolCalls = await Promise.all(
          message.toolCalls.map(async (call) => {
            const state = parseState(await this.store.get(key(tenantId, call.id)));
            return state ? { ...call, state } : call;
          }),
        );
        return { ...message, toolCalls };
      }),
    );
  }
}

function parseState(text: string | null | undefined): ProviderState | undefined {
  const { provider, value } = asRecord(text ? safeJson(text) : undefined);
  return typeof provider === "string" && typeof value === "string" ? { provider, value } : undefined;
}

function key(tenantId: string, callId: string): string {
  return `${STATE_PREFIX}${JSON.stringify([tenantId, callId])}`;
}
