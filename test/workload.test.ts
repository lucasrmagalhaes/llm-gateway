import { describe, expect, it } from "vitest";
import { buildWorkload, inspectWorkload, isSemanticFalsePositive } from "../src/benchmark/workload.js";
import { DEFAULT_SEMANTIC_THRESHOLD } from "../src/cache/embeddings.js";

describe("carga do benchmark", () => {
  it("mistura cerca de 40 por cento de repeticao, 20 de parafrase e 40 de texto novo", () => {
    const workload = buildWorkload(600);
    expect(workload.serial.length + workload.burst.length).toBe(600);
    expect(workload.counts.exata / 600).toBeCloseTo(0.4, 2);
    expect(workload.counts.parafrase / 600).toBeCloseTo(0.2, 2);
    expect((workload.counts.primeira + workload.counts.unica) / 600).toBeCloseTo(0.4, 2);
  });

  it("separa parafrase de pergunta diferente abaixo do limiar", () => {
    const report = inspectWorkload(buildWorkload(600));
    expect(report.minParaphrase).toBeGreaterThanOrEqual(DEFAULT_SEMANTIC_THRESHOLD);
    expect(report.maxCrossQuestion).toBeLessThan(DEFAULT_SEMANTIC_THRESHOLD);
    expect(report.maxNearMiss).toBeLessThan(DEFAULT_SEMANTIC_THRESHOLD);
    expect(report.maxUnique).toBeLessThan(DEFAULT_SEMANTIC_THRESHOLD);
    expect(report.maxUniquePair).toBeLessThan(DEFAULT_SEMANTIC_THRESHOLD);
  });

  it("nao repete pergunta inedita", () => {
    const uniques = buildWorkload(3000)
      .burst.filter((item) => item.kind === "unica")
      .map((item) => item.prompt);
    expect(new Set(uniques).size).toBe(uniques.length);
    expect(() => buildWorkload(30_000)).toThrow(/ineditas/);
  });

  it("marca falso positivo quando o cache semantico devolve outra pergunta", () => {
    const item = {
      kind: "parafrase" as const,
      questionId: "q01",
      prompt: "em uma frase explique o que e um circuit breaker",
      sameQuestion: [
        "explique em uma frase o que e um circuit breaker",
        "em uma frase explique o que e um circuit breaker",
      ],
    };
    expect(
      isSemanticFalsePositive(item, "semantic", "Mock mock-1: explique em uma frase o que e um circuit breaker"),
    ).toBe(false);
    expect(isSemanticFalsePositive(item, "semantic", "Mock mock-1: liste vantagens de um gateway de modelos")).toBe(
      true,
    );
    expect(isSemanticFalsePositive(item, "exact", "Mock mock-1: outra coisa")).toBe(false);
    expect(
      isSemanticFalsePositive(
        { ...item, kind: "unica", questionId: null, sameQuestion: [] },
        "semantic",
        "Mock mock-1: qualquer",
      ),
    ).toBe(true);
  });
});
