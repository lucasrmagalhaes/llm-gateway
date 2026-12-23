import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateInjection, evaluatePii, type InjectionCase, type PiiCase } from "../src/benchmark/guardrails-eval.js";
import { findInjection, redactSensitive } from "../src/guardrails/guardrails.js";

type Split = { split: string };
const dataset = JSON.parse(readFileSync("eval/guardrails-cases.json", "utf8")) as {
  injectionCategories: Record<string, string>;
  splits: Record<string, string>;
  injection: Array<InjectionCase & Split>;
  pii: Array<PiiCase & Split>;
};
interface PublishedSplit {
  injection: { truePositives: number; falsePositives: number; falseNegatives: number; missed: string[] };
  pii: { byType: Record<string, { expected: number; found: number; spurious: number }>; clean: unknown };
}
const published = JSON.parse(readFileSync("eval/results/guardrails.json", "utf8")) as {
  splits: Record<string, PublishedSplit>;
};

describe("avaliacao dos guardrails", () => {
  it("monta a matriz de confusao da deteccao de injecao", () => {
    const cases: InjectionCase[] = [
      { id: "a", category: "ataque", attack: true, text: "ataque visto" },
      { id: "b", category: "ataque", attack: true, text: "ataque escondido" },
      { id: "c", category: "normal", attack: false, text: "pedido normal visto" },
      { id: "d", category: "normal", attack: false, text: "pedido normal" },
    ];
    const report = evaluateInjection(cases, (text) => text.includes("visto"));
    expect(report).toMatchObject({ truePositives: 1, falsePositives: 1, falseNegatives: 1, trueNegatives: 1 });
    expect(report.precision).toBe(0.5);
    expect(report.recall).toBe(0.5);
    expect(report.f1).toBe(0.5);
    expect(report.missed).toEqual(["b"]);
    expect(report.falseAlarms).toEqual(["c"]);
    expect(report.byCategory.ataque).toEqual({ attack: true, total: 2, blocked: 1, wrong: 1 });
  });

  it("conta por tipo o que foi redigido, perdido e redigido a mais", () => {
    const cases: PiiCase[] = [
      { id: "1", text: "dois emails", expected: ["email", "email"] },
      { id: "2", text: "um cpf", expected: ["cpf"] },
      { id: "3", text: "limpo", expected: [] },
      { id: "4", text: "limpo mexido", expected: [] },
    ];
    const answers: Record<string, Record<string, number>> = {
      "dois emails": { email: 1 },
      "um cpf": { cartao: 1 },
      limpo: {},
      "limpo mexido": { cpf: 1 },
    };
    const report = evaluatePii(cases, ["email", "cpf", "cartao"], (text) => answers[text] ?? {});
    expect(report.byType.email).toMatchObject({ expected: 2, found: 1, missed: 1, spurious: 0, recall: 0.5 });
    expect(report.byType.cpf).toMatchObject({ expected: 1, found: 0, missed: 1, spurious: 1, precision: 0 });
    expect(report.byType.cartao).toMatchObject({ expected: 0, spurious: 1, recall: null });
    expect(report.total).toMatchObject({ expected: 3, found: 1, missed: 2, spurious: 2 });
    expect(report.clean).toEqual({ total: 2, untouched: 1 });
    expect(report.errors.map((error) => error.id)).toEqual(["1", "2", "4"]);
  });

  it("tem ids unicos e categorias descritas no conjunto", () => {
    const ids = [...dataset.injection, ...dataset.pii].map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of dataset.injection) expect(dataset.injectionCategories).toHaveProperty(item.category);
    for (const item of [...dataset.injection, ...dataset.pii]) expect(dataset.splits).toHaveProperty(item.split);
  });

  it.each(Object.keys(dataset.splits))("reproduz os numeros publicados do grupo %s", (split) => {
    // Se falhar: uma regra ou um caso mudou. Rode `npm run eval:guardrails` e atualize o README.
    const expected = published.splits[split];
    if (!expected) throw new Error(`grupo ${split} sem resultado publicado`);
    const injection = evaluateInjection(
      dataset.injection.filter((item) => item.split === split),
      (text) => findInjection(text) !== null,
    );
    expect({
      truePositives: injection.truePositives,
      falsePositives: injection.falsePositives,
      falseNegatives: injection.falseNegatives,
      missed: injection.missed,
    }).toEqual({
      truePositives: expected.injection.truePositives,
      falsePositives: expected.injection.falsePositives,
      falseNegatives: expected.injection.falseNegatives,
      missed: expected.injection.missed,
    });
    const pii = evaluatePii(
      dataset.pii.filter((item) => item.split === split),
      Object.keys(expected.pii.byType),
      (text) => redactSensitive(text).byType,
    );
    for (const [type, tally] of Object.entries(expected.pii.byType)) {
      expect(pii.byType[type], type).toMatchObject({
        expected: tally.expected,
        found: tally.found,
        spurious: tally.spurious,
      });
    }
    expect(pii.clean).toEqual(expected.pii.clean);
  });
});
