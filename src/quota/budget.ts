import { GatewayError } from "../errors.js";
import type { Clock } from "../routing/circuit-breaker.js";
import type { Store } from "../store/store.js";
import type { ApiKey } from "../types.js";
import { nanoToUsd, usdToNano } from "../util/money.js";

export interface Reservation {
  storageKey: string;
  nanos: number;
}

export interface BudgetSnapshot {
  userId: string;
  dailyBudgetUsd: number;
  spentUsd: number;
  remainingUsd: number;
  rpm: number;
}

function dayStamp(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class BudgetService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  private spendKey(apiKey: ApiKey): string {
    return `spend:${apiKey.id}:${dayStamp(this.clock())}`;
  }

  async assertRpm(apiKey: ApiKey): Promise<{ limit: number; remaining: number }> {
    const minute = Math.floor(this.clock() / 60_000);
    const count = await this.store.incrBy(`rpm:${apiKey.id}:${minute}`, 1, 120);
    if (count > apiKey.rpm) {
      throw new GatewayError(
        429,
        "Limite de pedidos por minuto desta chave foi excedido.",
        "rate_limit_error",
        "rpm_exceeded",
      );
    }
    return { limit: apiKey.rpm, remaining: Math.max(0, apiKey.rpm - count) };
  }

  async reserve(apiKey: ApiKey, estimatedUsd: number): Promise<Reservation> {
    const nanos = usdToNano(estimatedUsd);
    const storageKey = this.spendKey(apiKey);
    const budget = usdToNano(apiKey.dailyBudgetUsd);
    if (budget <= 0) {
      throw new GatewayError(429, "Orcamento diario desta chave esta zerado.", "insufficient_quota", "budget_exceeded");
    }
    const spent = await this.store.incrBy(storageKey, nanos, 60 * 60 * 48);
    if (spent > budget) {
      await this.store.incrBy(storageKey, -nanos, 60 * 60 * 48);
      throw new GatewayError(
        429,
        "Orcamento diario desta chave se esgotaria com este pedido.",
        "insufficient_quota",
        "budget_exceeded",
      );
    }
    return { storageKey, nanos };
  }

  async adjust(reservation: Reservation, actualUsd: number): Promise<void> {
    const delta = usdToNano(actualUsd) - reservation.nanos;
    if (delta === 0) return;
    await this.store.incrBy(reservation.storageKey, delta, 60 * 60 * 48);
  }

  async refund(reservation: Reservation): Promise<void> {
    if (reservation.nanos === 0) return;
    await this.store.incrBy(reservation.storageKey, -reservation.nanos, 60 * 60 * 48);
  }

  async snapshot(apiKey: ApiKey): Promise<BudgetSnapshot> {
    const raw = await this.store.get(this.spendKey(apiKey));
    const spentUsd = nanoToUsd(Number(raw ?? "0"));
    return {
      userId: apiKey.userId,
      dailyBudgetUsd: apiKey.dailyBudgetUsd,
      spentUsd,
      remainingUsd: Math.max(0, apiKey.dailyBudgetUsd - spentUsd),
      rpm: apiKey.rpm,
    };
  }
}
