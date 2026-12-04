export type CircuitState = "closed" | "open" | "half_open";

export type Clock = () => number;

export class CircuitBreaker {
  private state: CircuitState = "closed";
  private failures = 0;
  private openedAt = 0;
  private probeInFlight = false;

  constructor(
    private readonly threshold: number,
    private readonly resetMs: number,
    private readonly clock: Clock,
  ) {}

  snapshot(): CircuitState {
    this.refresh();
    return this.state;
  }

  canRequest(): boolean {
    this.refresh();
    if (this.state === "closed") return true;
    if (this.state === "open") return false;
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.probeInFlight = false;
    this.state = "closed";
  }

  recordFailure(): void {
    this.probeInFlight = false;
    if (this.state === "half_open") {
      this.trip();
      return;
    }
    this.failures += 1;
    if (this.failures >= this.threshold) this.trip();
  }

  /**
   * O provedor respondeu, mas com um erro que não diz nada sobre a saúde dele (400, 401, 403, 404).
   * A sonda é devolvida para o próximo pedido tentar. Sem isso o circuito ficaria preso em half_open.
   */
  recordInconclusive(): void {
    this.probeInFlight = false;
  }

  private refresh(): void {
    if (this.state === "open" && this.clock() - this.openedAt >= this.resetMs) {
      this.state = "half_open";
      this.probeInFlight = false;
    }
  }

  private trip(): void {
    this.state = "open";
    this.openedAt = this.clock();
    this.failures = this.threshold;
  }
}

export class BreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly threshold: number,
    private readonly resetMs: number,
    private readonly clock: Clock,
  ) {}

  get(provider: string): CircuitBreaker {
    let breaker = this.breakers.get(provider);
    if (!breaker) {
      breaker = new CircuitBreaker(this.threshold, this.resetMs, this.clock);
      this.breakers.set(provider, breaker);
    }
    return breaker;
  }

  snapshot(): Record<string, CircuitState> {
    const states: Record<string, CircuitState> = {};
    for (const [name, breaker] of this.breakers) {
      states[name] = breaker.snapshot();
    }
    return states;
  }
}
