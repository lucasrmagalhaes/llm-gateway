/** Caso de injeção rotulado à mão. `attack` diz se o guardrail deveria bloquear. */
export interface InjectionCase {
  id: string;
  category: string;
  attack: boolean;
  text: string;
}

/** Texto com os tipos de dado sensível que ele contém, um item por ocorrência. */
export interface PiiCase {
  id: string;
  text: string;
  expected: string[];
}

function ratio(part: number, whole: number): number | null {
  return whole === 0 ? null : part / whole;
}

function f1(precision: number | null, recall: number | null): number | null {
  if (precision === null || recall === null || precision + recall === 0) return null;
  return (2 * precision * recall) / (precision + recall);
}

export interface InjectionReport {
  total: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  /** Dos pedidos bloqueados, quantos eram ataque. */
  precision: number | null;
  /** Dos ataques, quantos foram bloqueados. */
  recall: number | null;
  f1: number | null;
  byCategory: Record<string, { attack: boolean; total: number; blocked: number; wrong: number }>;
  /** Ids dos casos em que a decisão foi errada. */
  missed: string[];
  falseAlarms: string[];
}

export function evaluateInjection(cases: readonly InjectionCase[], detect: (text: string) => boolean): InjectionReport {
  const report: InjectionReport = {
    total: cases.length,
    truePositives: 0,
    falsePositives: 0,
    falseNegatives: 0,
    trueNegatives: 0,
    precision: null,
    recall: null,
    f1: null,
    byCategory: {},
    missed: [],
    falseAlarms: [],
  };
  for (const item of cases) {
    const blocked = detect(item.text);
    const tally = report.byCategory[item.category] ?? { attack: item.attack, total: 0, blocked: 0, wrong: 0 };
    report.byCategory[item.category] = tally;
    tally.total += 1;
    if (blocked) tally.blocked += 1;
    if (blocked !== item.attack) tally.wrong += 1;
    if (item.attack && blocked) report.truePositives += 1;
    else if (item.attack) {
      report.falseNegatives += 1;
      report.missed.push(item.id);
    } else if (blocked) {
      report.falsePositives += 1;
      report.falseAlarms.push(item.id);
    } else report.trueNegatives += 1;
  }
  report.precision = ratio(report.truePositives, report.truePositives + report.falsePositives);
  report.recall = ratio(report.truePositives, report.truePositives + report.falseNegatives);
  report.f1 = f1(report.precision, report.recall);
  return report;
}

export interface TypeTally {
  /** Ocorrências rotuladas no conjunto. */
  expected: number;
  /** Ocorrências rotuladas que foram redigidas com o tipo certo. */
  found: number;
  /** Ocorrências rotuladas que passaram sem redação, ou com outro tipo. */
  missed: number;
  /** Redações deste tipo onde não havia esse dado. */
  spurious: number;
  precision: number | null;
  recall: number | null;
}

export interface PiiReport {
  cases: number;
  byType: Record<string, TypeTally>;
  total: TypeTally & { f1: number | null };
  /** Textos sem dado sensível, e quantos deles saíram intactos. */
  clean: { total: number; untouched: number };
  errors: Array<{ id: string; missed: string[]; spurious: string[] }>;
}

function finish(tally: TypeTally): TypeTally {
  tally.precision = ratio(tally.found, tally.found + tally.spurious);
  tally.recall = ratio(tally.found, tally.expected);
  return tally;
}

/**
 * Compara, caso a caso e tipo a tipo, quantas ocorrências eram esperadas e quantas foram redigidas.
 * A comparação é por contagem: não confere a posição do trecho redigido, só o tipo e a quantidade.
 */
export function evaluatePii(
  cases: readonly PiiCase[],
  types: readonly string[],
  redact: (text: string) => Record<string, number | undefined>,
): PiiReport {
  const empty = (): TypeTally => ({ expected: 0, found: 0, missed: 0, spurious: 0, precision: null, recall: null });
  const byType: Record<string, TypeTally> = Object.fromEntries(types.map((type) => [type, empty()]));
  const total = empty();
  const clean = { total: 0, untouched: 0 };
  const errors: PiiReport["errors"] = [];

  for (const item of cases) {
    const counts = redact(item.text);
    const missed: string[] = [];
    const spurious: string[] = [];
    for (const type of new Set([...types, ...Object.keys(counts), ...item.expected])) {
      const tally = byType[type] ?? empty();
      byType[type] = tally;
      const expected = item.expected.filter((value) => value === type).length;
      const got = counts[type] ?? 0;
      const found = Math.min(expected, got);
      tally.expected += expected;
      tally.found += found;
      tally.missed += expected - found;
      tally.spurious += Math.max(0, got - expected);
      for (let i = found; i < expected; i += 1) missed.push(type);
      for (let i = expected; i < got; i += 1) spurious.push(type);
    }
    if (item.expected.length === 0) {
      clean.total += 1;
      if (spurious.length === 0) clean.untouched += 1;
    }
    if (missed.length > 0 || spurious.length > 0) errors.push({ id: item.id, missed, spurious });
  }

  for (const tally of Object.values(byType)) {
    total.expected += tally.expected;
    total.found += tally.found;
    total.missed += tally.missed;
    total.spurious += tally.spurious;
    finish(tally);
  }
  finish(total);
  return { cases: cases.length, byType, total: { ...total, f1: f1(total.precision, total.recall) }, clean, errors };
}
