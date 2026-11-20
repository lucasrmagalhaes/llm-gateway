/**
 * Percentil por nearest-rank: posicao = ceil(p/100 * n) - 1 sobre a amostra ordenada.
 * Com a janela vazia o resultado e null, para nao parecer uma latencia medida de zero.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const index = Math.min(sorted.length - 1, Math.max(0, rank));
  return sorted[index] ?? null;
}

export class LatencyWindow {
  private readonly samples: number[] = [];
  private cursor = 0;

  constructor(private readonly capacity: number) {}

  add(value: number): void {
    if (this.samples.length < this.capacity) {
      this.samples.push(value);
      return;
    }
    this.samples[this.cursor] = value;
    this.cursor = (this.cursor + 1) % this.capacity;
  }

  count(): number {
    return this.samples.length;
  }

  p50(): number | null {
    return percentile(this.samples, 50);
  }

  p95(): number | null {
    return percentile(this.samples, 95);
  }

  values(): number[] {
    return [...this.samples];
  }

  reset(): void {
    this.samples.length = 0;
    this.cursor = 0;
  }
}
