/** Intervalo de confiança de uma proporção. Os dois extremos ficam entre 0 e 1. */
export interface Interval {
  low: number;
  high: number;
}

/**
 * Intervalo de Wilson para `successes` em `total` tentativas. Com z = 1,96 é o intervalo de 95%.
 *
 * Foi escolhido em vez do intervalo normal (p ± z·√(p(1-p)/n)) porque continua válido com amostra
 * pequena e com proporção 0 ou 1, que é o caso de várias fatias destes conjuntos.
 * Devolve null quando não há tentativa.
 */
export function wilson(successes: number, total: number, z = 1.96): Interval | null {
  if (!Number.isInteger(successes) || !Number.isInteger(total) || successes < 0 || successes > total) {
    throw new RangeError(`proporção inválida: ${successes} de ${total}`);
  }
  if (total === 0) return null;
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denominator;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}
