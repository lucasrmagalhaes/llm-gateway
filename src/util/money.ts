/** Nano-dolar: 1 USD = 1e9. Inteiro evita erro de ponto flutuante na cota. */
export const NANO = 1_000_000_000;

export function usdToNano(usd: number): number {
  return Math.round(usd * NANO);
}

export function nanoToUsd(nano: number): number {
  return nano / NANO;
}

export function costNano(
  inputPerMillion: number,
  outputPerMillion: number,
  promptTokens: number,
  completionTokens: number,
): number {
  const usd = (promptTokens * inputPerMillion + completionTokens * outputPerMillion) / 1_000_000;
  return usdToNano(usd);
}
