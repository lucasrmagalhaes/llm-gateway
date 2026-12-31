import type { CatalogModel, RequestedOptions } from "../types.js";

/** Primeiro parâmetro recusado de uma lista de pares [parâmetro, recusado]. Null quando o modelo aceita todos. */
export function firstRejected(checks: Array<[param: string, rejected: boolean]>): string | null {
  return checks.find(([, rejected]) => rejected)?.[0] ?? null;
}

/**
 * Parâmetros que o pedido traz e que este modelo atende sem usar. Só `temperature`: perder a amostragem muda
 * menos a resposta do que perder o provedor. `extra` é a regra própria do adaptador, além da do catálogo.
 */
export function ignoredTemperature(model: CatalogModel, { temperature }: RequestedOptions, extra = false): string[] {
  return temperature !== undefined && (model.acceptsTemperature === false || extra) ? ["temperature"] : [];
}
