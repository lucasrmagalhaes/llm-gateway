/** Primeiro parâmetro recusado de uma lista de pares [parâmetro, recusado]. Null quando o modelo aceita todos. */
export function firstRejected(checks: Array<[param: string, rejected: boolean]>): string | null {
  return checks.find(([, rejected]) => rejected)?.[0] ?? null;
}
