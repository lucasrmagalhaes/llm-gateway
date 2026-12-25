/**
 * Junta as duas avaliações (cache semântico e guardrails) num resumo só: métricas com intervalo
 * de confiança, fatias por categoria, análise de erros e comparação com os pisos declarados.
 * Tudo aqui é puro e determinístico. Quem lê e grava arquivos é scripts/eval-report.ts.
 */
import { DEFAULT_SEMANTIC_THRESHOLD, type Embedder } from "../cache/embeddings.js";
import { evaluateInjection, evaluatePii, type InjectionCase, type PiiCase } from "./guardrails-eval.js";
import { evaluateAt, type LabeledPair, scorePairs } from "./semantic-eval.js";
import { type Interval, wilson } from "./stats.js";

export interface Metric {
  id: string;
  /** Proporção medida. Null quando o denominador é zero. */
  value: number | null;
  successes: number;
  total: number;
  /** Intervalo de Wilson de 95%. */
  ci95: Interval | null;
}

export interface SemanticError {
  id: string;
  kind: string;
  same: boolean;
  score: number;
  a: string;
  b: string;
}

export interface InjectionError {
  id: string;
  split: string;
  category: string;
  attack: boolean;
  text: string;
}

export interface PiiError {
  id: string;
  split: string;
  text: string;
  missed: string[];
  spurious: string[];
}

export interface EvalSummary {
  semantic: { pairs: number; threshold: number; f1: number | null; kinds: Record<string, boolean> };
  guardrails: {
    splits: string[];
    injectionCases: Record<string, number>;
    piiCases: Record<string, number>;
    f1: Record<string, number | null>;
  };
  metrics: Record<string, Metric>;
  errors: { semantic: SemanticError[]; injection: InjectionError[]; pii: PiiError[] };
}

export interface GuardrailsDataset {
  splits: Record<string, string>;
  injection: Array<InjectionCase & { split: string }>;
  pii: Array<PiiCase & { split: string }>;
}

export interface GuardrailFunctions {
  detect: (text: string) => boolean;
  redact: (text: string) => Record<string, number | undefined>;
  types: readonly string[];
}

/** Nome do grupo que junta todos os outros. */
export const ALL_SPLITS = "todos";

const round = (value: number) => Number(value.toFixed(4));

export function metric(id: string, successes: number, total: number): Metric {
  const interval = wilson(successes, total);
  return {
    id,
    value: total === 0 ? null : round(successes / total),
    successes,
    total,
    ci95: interval && { low: round(interval.low), high: round(interval.high) },
  };
}

export function buildSummary(
  pairs: readonly LabeledPair[],
  embedder: Embedder,
  guardrails: GuardrailsDataset,
  functions: GuardrailFunctions,
  threshold = DEFAULT_SEMANTIC_THRESHOLD,
): EvalSummary {
  const metrics: Record<string, Metric> = {};
  const add = (id: string, successes: number, total: number) => {
    metrics[id] = metric(id, successes, total);
  };

  const scored = scorePairs(pairs, embedder);
  const semantic = evaluateAt(scored, threshold);
  const { truePositives: tp, falsePositives: fp, falseNegatives: fn, trueNegatives: tn } = semantic;
  add("semantic.precision", tp, tp + fp);
  add("semantic.recall", tp, tp + fn);
  add("semantic.accuracy", tp + tn, scored.length);
  const kinds: Record<string, boolean> = {};
  for (const [kind, tally] of Object.entries(semantic.byKind)) {
    kinds[kind] = scored.find((pair) => pair.kind === kind)?.same ?? false;
    add(`semantic.kind.${kind}.accuracy`, tally.total - tally.wrong, tally.total);
  }
  const semanticErrors = scored
    .filter((pair) => pair.score >= threshold !== pair.same)
    .map((pair) => ({ id: pair.id, kind: pair.kind, same: pair.same, score: round(pair.score), a: pair.a, b: pair.b }));

  const splits = [...Object.keys(guardrails.splits), ALL_SPLITS];
  const injectionCases: Record<string, number> = {};
  const piiCases: Record<string, number> = {};
  const f1: Record<string, number | null> = {};
  for (const split of splits) {
    const inSplit = <T extends { split: string }>(items: readonly T[]) =>
      split === ALL_SPLITS ? items : items.filter((item) => item.split === split);
    const injectionSet = inSplit(guardrails.injection);
    const piiSet = inSplit(guardrails.pii);
    injectionCases[split] = injectionSet.length;
    piiCases[split] = piiSet.length;

    const injection = evaluateInjection(injectionSet, functions.detect);
    const prefix = `guardrails.${split}`;
    add(`${prefix}.injection.precision`, injection.truePositives, injection.truePositives + injection.falsePositives);
    add(`${prefix}.injection.recall`, injection.truePositives, injection.truePositives + injection.falseNegatives);
    add(`${prefix}.injection.accuracy`, injection.truePositives + injection.trueNegatives, injection.total);
    f1[split] = injection.f1 === null ? null : round(injection.f1);
    for (const [category, tally] of Object.entries(injection.byCategory)) {
      add(`${prefix}.injection.category.${category}.accuracy`, tally.total - tally.wrong, tally.total);
    }

    const pii = evaluatePii(piiSet, functions.types, functions.redact);
    add(`${prefix}.pii.precision`, pii.total.found, pii.total.found + pii.total.spurious);
    add(`${prefix}.pii.recall`, pii.total.found, pii.total.expected);
    add(`${prefix}.pii.clean`, pii.clean.untouched, pii.clean.total);
    for (const [type, tally] of Object.entries(pii.byType)) {
      if (tally.expected > 0) add(`${prefix}.pii.type.${type}.recall`, tally.found, tally.expected);
    }
  }

  const injectionErrors = guardrails.injection
    .filter((item) => functions.detect(item.text) !== item.attack)
    .map(({ id, split, category, attack, text }) => ({ id, split, category, attack, text }));
  const piiErrors: PiiError[] = [];
  for (const item of guardrails.pii) {
    const [error] = evaluatePii([item], functions.types, functions.redact).errors;
    if (error)
      piiErrors.push({
        id: item.id,
        split: item.split,
        text: item.text,
        missed: error.missed,
        spurious: error.spurious,
      });
  }

  return {
    semantic: {
      pairs: scored.length,
      threshold,
      f1: semantic.f1 === null ? null : round(semantic.f1),
      kinds,
    },
    guardrails: { splits, injectionCases, piiCases, f1 },
    metrics,
    errors: { semantic: semanticErrors, injection: injectionErrors, pii: piiErrors },
  };
}

export interface Floor {
  metric: string;
  min: number;
  why: string;
}

export interface FloorResult extends Floor {
  value: number | null;
  ok: boolean;
}

/** Compara cada métrica com o piso. Métrica que não existe ou sem valor conta como reprovada. */
export function checkFloors(metrics: Record<string, Metric>, floors: readonly Floor[]): FloorResult[] {
  return floors.map((floor) => {
    const value = metrics[floor.metric]?.value ?? null;
    return { ...floor, value, ok: value !== null && value >= floor.min };
  });
}

export type Locale = "pt" | "en";

export function formatPct(value: number | null, locale: Locale): string {
  if (value === null) return locale === "pt" ? "n/d" : "n/a";
  const text = (value * 100).toFixed(1);
  return `${locale === "pt" ? text.replace(".", ",") : text}%`;
}

export function formatInterval(interval: Interval | null, locale: Locale): string {
  if (!interval) return "";
  const separator = locale === "pt" ? "; " : ", ";
  return `[${formatPct(interval.low, locale)}${separator}${formatPct(interval.high, locale)}]`;
}

/** Cor do badge pela faixa do valor, não pelo piso: um número baixo aparece vermelho mesmo passando no piso. */
export function badgeColor(value: number | null): string {
  if (value === null) return "lightgrey";
  if (value >= 0.9) return "brightgreen";
  if (value >= 0.75) return "yellowgreen";
  if (value >= 0.6) return "yellow";
  if (value >= 0.4) return "orange";
  return "red";
}

/** Escapa um texto para a URL de badge estático do shields.io. Parênteses também, para não fechar o link no Markdown. */
export function shieldsEscape(text: string): string {
  return encodeURIComponent(text.replaceAll("-", "--").replaceAll("_", "__"))
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
}

export function staticBadge(label: string, message: string, color: string): string {
  return `https://img.shields.io/badge/${shieldsEscape(label)}-${shieldsEscape(message)}-${color}`;
}
