import { describe, expect, it } from "vitest";
import { GatewayError } from "../src/errors.js";
import { BudgetService } from "../src/quota/budget.js";
import { MemoryStore } from "../src/store/store.js";
import type { ApiKey } from "../src/types.js";

const DAY = 24 * 60 * 60 * 1000;

function setup(overrides: Partial<ApiKey> = {}) {
  let now = Date.UTC(2026, 0, 15, 12, 0, 0);
  const apiKey: ApiKey = { id: "k1", secret: "sk-a", userId: "ana", dailyBudgetUsd: 1, rpm: 3, ...overrides };
  const budget = new BudgetService(new MemoryStore(), () => now);
  return {
    apiKey,
    budget,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function rejection(promise: Promise<unknown>): Promise<GatewayError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error("esperava uma recusa");
}

describe("cota", () => {
  it("conta pedidos por minuto e libera na virada do minuto", async () => {
    const { apiKey, budget, advance } = setup();
    expect(await budget.assertRpm(apiKey)).toEqual({ limit: 3, remaining: 2 });
    await budget.assertRpm(apiKey);
    expect(await budget.assertRpm(apiKey)).toEqual({ limit: 3, remaining: 0 });
    const error = await rejection(budget.assertRpm(apiKey));
    expect(error).toMatchObject({ statusCode: 429, code: "rpm_exceeded" });
    advance(60_000);
    expect((await budget.assertRpm(apiKey)).remaining).toBe(2);
  });

  it("reserva, ajusta para o custo real e devolve em caso de falha", async () => {
    const { apiKey, budget } = setup();
    const reservation = await budget.reserve(apiKey, 0.4);
    expect((await budget.snapshot(apiKey)).spentUsd).toBeCloseTo(0.4, 9);

    await budget.adjust(reservation, 0.25);
    expect(await budget.snapshot(apiKey)).toMatchObject({ userId: "ana", dailyBudgetUsd: 1, rpm: 3 });
    expect((await budget.snapshot(apiKey)).spentUsd).toBeCloseTo(0.25, 9);
    expect((await budget.snapshot(apiKey)).remainingUsd).toBeCloseTo(0.75, 9);

    const failed = await budget.reserve(apiKey, 0.5);
    await budget.refund(failed);
    expect((await budget.snapshot(apiKey)).spentUsd).toBeCloseTo(0.25, 9);
  });

  it("recusa o pedido que estouraria o orcamento sem deixar a reserva para tras", async () => {
    const { apiKey, budget } = setup();
    await budget.reserve(apiKey, 0.9);
    const error = await rejection(budget.reserve(apiKey, 0.2));
    expect(error).toMatchObject({ statusCode: 429, code: "budget_exceeded", type: "insufficient_quota" });
    expect((await budget.snapshot(apiKey)).spentUsd).toBeCloseTo(0.9, 9);
    // O que cabe ainda passa.
    await budget.reserve(apiKey, 0.1);
  });

  it("nao acumula erro de ponto flutuante em muitas reservas pequenas", async () => {
    const { apiKey, budget } = setup();
    for (let i = 0; i < 1000; i += 1) await budget.reserve(apiKey, 0.0001);
    expect((await budget.snapshot(apiKey)).spentUsd).toBe(0.1);
  });

  it("recusa chave com orcamento zerado", async () => {
    const { apiKey, budget } = setup({ dailyBudgetUsd: 0 });
    expect((await rejection(budget.reserve(apiKey, 0.000001))).code).toBe("budget_exceeded");
  });

  it("zera o gasto na virada do dia (UTC) e separa as chaves", async () => {
    const { apiKey, budget, advance } = setup();
    await budget.reserve(apiKey, 0.9);
    expect((await budget.snapshot({ ...apiKey, id: "k2" })).spentUsd).toBe(0);
    advance(DAY);
    expect((await budget.snapshot(apiKey)).spentUsd).toBe(0);
    await budget.reserve(apiKey, 0.9);
  });
});
