import type { Store } from "../store/store.js";
import type { ChatMessage, ToolCall } from "../types.js";

/** Uma conversa com ferramenta pode esperar horas por uma aprovação humana. Depois disso vale o valor substituto. */
const TTL_SECONDS = 24 * 60 * 60;

/**
 * Guarda a assinatura que o Gemini manda com uma chamada e exige de volta com o resultado.
 * O formato da OpenAI não tem campo para ela, e o runTools do SDK oficial descarta campos extras.
 * A chave inclui o cliente: um id de chamada repetido por outro cliente não acha nada.
 */
export class SignatureStore {
  constructor(private readonly store: Store) {}

  async remember(tenantId: string, calls: ToolCall[] = []): Promise<void> {
    await Promise.all(
      calls.flatMap(({ id, signature }) =>
        signature ? [this.store.set(key(tenantId, id), signature, TTL_SECONDS)] : [],
      ),
    );
  }

  /** Devolve as mensagens com as assinaturas conhecidas nas chamadas. */
  async recall(tenantId: string, messages: ChatMessage[]): Promise<ChatMessage[]> {
    return Promise.all(
      messages.map(async (message) => {
        if (!message.toolCalls) return message;
        const toolCalls = await Promise.all(
          message.toolCalls.map(async (call) => {
            const signature = await this.store.get(key(tenantId, call.id));
            return signature ? { ...call, signature } : call;
          }),
        );
        return { ...message, toolCalls };
      }),
    );
  }
}

function key(tenantId: string, callId: string): string {
  return `toolsig:${JSON.stringify([tenantId, callId])}`;
}
