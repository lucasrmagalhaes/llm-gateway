/** Pedidos em andamento, por chave. Quem chega com a mesma chave recebe o que já está em voo. */
export class InFlight<T> {
  private readonly flights = new Map<string, T>();

  /**
   * Sem chave, o pedido não pode ser juntado e `start` roda sempre. A procura e o registro acontecem sem
   * nenhuma espera no meio, então dois pedidos simultâneos nunca começam os dois.
   */
  join(key: string | undefined, start: (release: () => void) => T): { flight: T; leader: boolean } {
    const current = key === undefined ? undefined : this.flights.get(key);
    if (current !== undefined) return { flight: current, leader: false };
    let released = false;
    const flight = start(() => {
      // Um voo que já saiu não pode tirar do mapa o que entrou no lugar dele.
      if (!released && key !== undefined && this.flights.get(key) === flight) this.flights.delete(key);
      released = true;
    });
    if (key !== undefined && !released) this.flights.set(key, flight);
    return { flight, leader: true };
  }
}

/** Um stream com um ou mais clientes. A chamada ao provedor só é cancelada quando o último desiste. */
export class SharedStream<T> {
  private readonly controller = new AbortController();
  private clients = 0;
  readonly opened: Promise<T>;

  constructor(
    open: (signal: AbortSignal) => Promise<T>,
    private readonly release: () => void,
  ) {
    this.opened = open(this.controller.signal);
  }

  attach(disconnect: AbortSignal): void {
    this.clients += 1;
    const leave = () => {
      this.clients -= 1;
      if (this.clients > 0) return;
      // Sai da lista antes de cancelar: quem chegar agora precisa de uma chamada nova.
      this.release();
      this.controller.abort();
    };
    if (disconnect.aborted) leave();
    else disconnect.addEventListener("abort", leave, { once: true });
  }
}

/** Eventos guardados para vários leitores. Quem entra no meio recebe tudo desde o começo. */
export class Broadcast<T> {
  private readonly events: T[] = [];
  private closed = false;
  private wake: () => void = () => undefined;
  private changed = this.nextChange();

  private nextChange(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }

  private notify(): void {
    this.wake();
    this.changed = this.nextChange();
  }

  publish(event: T): void {
    this.events.push(event);
    this.notify();
  }

  close(): void {
    this.closed = true;
    this.notify();
  }

  /** Termina quando a transmissão fecha ou quando este leitor desiste. */
  async *read(disconnect: AbortSignal): AsyncGenerator<T> {
    const gone = new Promise<void>((resolve) => {
      disconnect.addEventListener("abort", () => resolve(), { once: true });
    });
    for (let next = 0; !disconnect.aborted; ) {
      const event = this.events[next];
      if (event !== undefined) {
        next += 1;
        yield event;
      } else if (this.closed) {
        return;
      } else {
        await Promise.race([this.changed, gone]);
      }
    }
  }
}
