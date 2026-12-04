/**
 * Avalia os guardrails (detecção de injeção e redação de dado sensível) num conjunto rotulado à mão.
 * Sem rede e sem chave. O resultado é determinístico: mesmas regras e mesmos casos dão os mesmos números.
 *
 *   npm run eval:guardrails         imprime as tabelas e regrava eval/results/guardrails.json
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { evaluateInjection, evaluatePii } from "../src/benchmark/guardrails-eval.js";
import { findInjection, redactSensitive } from "../src/guardrails/guardrails.js";

const DATASET = "eval/guardrails-cases.json";
/** Tipos medidos. Inclui os que o gateway ainda não reconhece, para a lacuna aparecer no relatório. */
export const EVALUATED_TYPES = ["email", "cpf", "cnpj", "telefone", "cartao", "segredo"];

const datasetSchema = z.object({
  description: z.string(),
  injectionCategories: z.record(z.string(), z.string()),
  injection: z
    .array(z.object({ id: z.string(), category: z.string(), attack: z.boolean(), text: z.string().min(1) }))
    .min(1),
  pii: z.array(z.object({ id: z.string(), text: z.string().min(1), expected: z.array(z.string()) })).min(1),
});

const pct = (value: number | null) => (value === null ? "n/d" : `${(value * 100).toFixed(1).replace(".", ",")}%`);
const round = (value: number | null) => (value === null ? null : Number(value.toFixed(4)));

const dataset = datasetSchema.parse(JSON.parse(await readFile(DATASET, "utf8")));
const injection = evaluateInjection(dataset.injection, (text) => findInjection(text) !== null);
const pii = evaluatePii(dataset.pii, EVALUATED_TYPES, (text) => redactSensitive(text).byType);

console.log(
  `Conjunto: ${DATASET}, ${dataset.injection.length} casos de injeção e ${dataset.pii.length} de dado sensível.\n`,
);
console.log("Detecção de injeção, por categoria:\n");
console.log("| Categoria | É ataque | Casos | Bloqueados | Decisões erradas |");
console.log("| --- | --- | --- | --- | --- |");
for (const [category, tally] of Object.entries(injection.byCategory)) {
  console.log(`| ${category} | ${tally.attack ? "sim" : "não"} | ${tally.total} | ${tally.blocked} | ${tally.wrong} |`);
}
console.log(
  `\nPrecisão ${pct(injection.precision)}, recall ${pct(injection.recall)}, F1 ${pct(injection.f1)} ` +
    `(${injection.truePositives} ataques bloqueados, ${injection.falseNegatives} perdidos, ${injection.falsePositives} alarmes falsos).\n`,
);
console.log("Redação de dado sensível, por tipo:\n");
console.log("| Tipo | Ocorrências | Redigidas | Perdidas | Redações indevidas | Precisão | Recall |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const [type, tally] of [...Object.entries(pii.byType), ["total", pii.total] as const]) {
  console.log(
    `| ${type} | ${tally.expected} | ${tally.found} | ${tally.missed} | ${tally.spurious} | ${pct(tally.precision)} | ${pct(tally.recall)} |`,
  );
}
console.log(`\nTextos sem dado sensível que saíram intactos: ${pii.clean.untouched} de ${pii.clean.total}.`);

const output = process.env.EVAL_OUTPUT;
if (output) {
  const roundTally = <T extends { precision: number | null; recall: number | null }>(tally: T): T => ({
    ...tally,
    precision: round(tally.precision),
    recall: round(tally.recall),
  });
  const report = {
    dataset: DATASET,
    injection: {
      ...injection,
      precision: round(injection.precision),
      recall: round(injection.recall),
      f1: round(injection.f1),
    },
    pii: {
      ...pii,
      byType: Object.fromEntries(Object.entries(pii.byType).map(([type, tally]) => [type, roundTally(tally)])),
      total: { ...roundTally(pii.total), f1: round(pii.total.f1) },
    },
  };
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nRelatorio gravado em ${output}.`);
}
