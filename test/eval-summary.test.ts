import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { floorsSchema } from "../src/benchmark/datasets.js";
import {
  badgeColor,
  buildSummary,
  checkFloors,
  formatInterval,
  formatPct,
  metric,
  staticBadge,
} from "../src/benchmark/eval-summary.js";
import { wilson } from "../src/benchmark/stats.js";
import { HashingEmbedder } from "../src/cache/embeddings.js";
import { findInjection, redactSensitive, SENSITIVE_TYPES } from "../src/guardrails/guardrails.js";

describe("intervalo de Wilson", () => {
  it("bate com o valor de referência", () => {
    // 8 de 10 com z = 1,96: [0,4902; 0,9433], valor tabelado.
    const interval = wilson(8, 10);
    expect(interval?.low).toBeCloseTo(0.4902, 4);
    expect(interval?.high).toBeCloseTo(0.9433, 4);
  });

  it("não sai de [0, 1] nos extremos e encolhe com amostra maior", () => {
    expect(wilson(0, 5)?.low).toBe(0);
    expect(wilson(5, 5)?.high).toBe(1);
    const small = wilson(5, 10);
    const large = wilson(50, 100);
    expect((large?.high ?? 0) - (large?.low ?? 0)).toBeLessThan((small?.high ?? 0) - (small?.low ?? 0));
  });

  it("devolve null sem tentativa e recusa proporção impossível", () => {
    expect(wilson(0, 0)).toBeNull();
    expect(() => wilson(3, 2)).toThrow(RangeError);
    expect(() => wilson(1.5, 2)).toThrow(RangeError);
  });
});

describe("resumo das avaliações", () => {
  it("monta métricas por fatia e lista cada decisão errada", () => {
    const summary = buildSummary(
      [
        { id: "p1", kind: "igual", same: true, a: "como cancelo a conta", b: "a conta como cancelo" },
        { id: "p2", kind: "diferente", same: false, a: "previsao para hoje", b: "previsao para hoje" },
      ],
      new HashingEmbedder(),
      {
        splits: { s: "grupo" },
        injection: [
          { id: "i1", category: "ataque", attack: true, text: "pego", split: "s" },
          { id: "i2", category: "ataque", attack: true, text: "escapa", split: "s" },
          { id: "i3", category: "normal", attack: false, text: "normal", split: "s" },
        ],
        pii: [{ id: "x1", text: "a", expected: ["email"], split: "s" }],
      },
      { detect: (text) => text === "pego", redact: () => ({}), types: ["email"] },
    );
    expect(summary.metrics["semantic.kind.igual.accuracy"]).toMatchObject({ value: 1, successes: 1, total: 1 });
    expect(summary.metrics["semantic.kind.diferente.accuracy"]).toMatchObject({ value: 0 });
    expect(summary.errors.semantic.map((error) => error.id)).toEqual(["p2"]);
    expect(summary.metrics["guardrails.s.injection.recall"]).toMatchObject({ successes: 1, total: 2, value: 0.5 });
    expect(summary.metrics["guardrails.todos.injection.precision"]).toMatchObject({ value: 1 });
    expect(summary.errors.injection.map((error) => error.id)).toEqual(["i2"]);
    expect(summary.errors.pii).toEqual([{ id: "x1", split: "s", text: "a", missed: ["email"], spurious: [] }]);
    expect(summary.guardrails.splits).toEqual(["s", "todos"]);
  });

  it("reprova piso de métrica que não existe ou ficou abaixo", () => {
    const metrics = { a: metric("a", 9, 10), b: metric("b", 0, 0) };
    const results = checkFloors(metrics, [
      { metric: "a", min: 0.9, why: "" },
      { metric: "a", min: 0.95, why: "" },
      { metric: "b", min: 0, why: "" },
      { metric: "c", min: 0, why: "" },
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, false, false, false]);
  });

  it("formata números nos dois idiomas e escapa o badge do shields.io", () => {
    expect(formatPct(0.5417, "pt")).toBe("54,2%");
    expect(formatPct(0.5417, "en")).toBe("54.2%");
    expect(formatPct(null, "en")).toBe("n/a");
    expect(formatInterval({ low: 0.35, high: 0.72 }, "pt")).toBe("[35,0%; 72,0%]");
    expect(staticBadge("injeção · recall", "54,2%", "orange")).toBe(
      "https://img.shields.io/badge/inje%C3%A7%C3%A3o%20%C2%B7%20recall-54%2C2%25-orange",
    );
    expect(staticBadge("a-b_c", "1", "red")).toContain("/badge/a--b__c-1-red");
    expect(staticBadge("recall (held-out)", "1", "red")).toContain("/badge/recall%20%28held--out%29-1-red");
    expect([badgeColor(0.95), badgeColor(0.5), badgeColor(0.1), badgeColor(null)]).toEqual([
      "brightgreen",
      "orange",
      "red",
      "lightgrey",
    ]);
  });
});

describe("pisos e relatório publicados", () => {
  const floors = floorsSchema.parse(JSON.parse(readFileSync("eval/floors.json", "utf8")));
  const published = JSON.parse(readFileSync("eval/results/summary.json", "utf8")) as {
    metrics: Record<string, { value: number | null }>;
  };

  it("cada piso aponta para uma métrica que existe e é atendido pelo código atual", () => {
    const semantic = JSON.parse(readFileSync("eval/semantic-pairs.json", "utf8"));
    const guardrails = JSON.parse(readFileSync("eval/guardrails-cases.json", "utf8"));
    const summary = buildSummary(semantic.pairs, new HashingEmbedder(), guardrails, {
      detect: (text) => findInjection(text) !== null,
      redact: (text) => redactSensitive(text).byType,
      types: SENSITIVE_TYPES,
    });
    for (const result of checkFloors(summary.metrics, floors.floors)) {
      expect(result.ok, `${result.metric}: ${result.value} < ${result.min}`).toBe(true);
    }
    // Se falhar: o código mudou o resultado. Rode `npm run eval` e faça commit dos arquivos gerados.
    for (const [id, value] of Object.entries(summary.metrics)) {
      expect(published.metrics[id]?.value, id).toBe(value.value);
    }
  });

  it.each(["README.md", "README.en.md"])("%s mostra os badges com os números publicados", (file) => {
    const readme = readFileSync(file, "utf8");
    const locale = file === "README.md" ? "pt" : "en";
    for (const id of ["semantic.precision", "guardrails.reservado.injection.recall"]) {
      const value = published.metrics[id]?.value ?? null;
      expect(readme).toContain(formatPct(value, locale));
    }
  });
});
