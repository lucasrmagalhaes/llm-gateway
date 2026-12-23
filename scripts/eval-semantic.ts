/**
 * Avalia o cache semântico num conjunto de pares rotulados, sem rede e sem chave.
 * O resultado é determinístico: o mesmo conjunto e o mesmo embedder dão os mesmos números.
 *
 *   npm run eval:semantic           imprime as tabelas e regrava eval/results/semantic-cache.json
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { evaluateAt, scorePairs, sweep, type ThresholdResult } from "../src/benchmark/semantic-eval.js";
import { DEFAULT_SEMANTIC_THRESHOLD, HashingEmbedder } from "../src/cache/embeddings.js";

const datasetSchema = z.object({
  description: z.string(),
  kinds: z.record(z.string(), z.string()),
  pairs: z
    .array(
      z.object({ id: z.string(), kind: z.string(), same: z.boolean(), a: z.string().min(1), b: z.string().min(1) }),
    )
    .min(1),
});

const DATASET = "eval/semantic-pairs.json";
const THRESHOLDS = [0.5, 0.6, 0.7, 0.75, 0.8, DEFAULT_SEMANTIC_THRESHOLD, 0.85, 0.9, 0.95];

const pct = (value: number | null) => (value === null ? "n/d" : `${(value * 100).toFixed(1).replace(".", ",")}%`);
const round = (value: number) => Number(value.toFixed(4));

function roundResult(result: ThresholdResult): ThresholdResult {
  return {
    ...result,
    precision: result.precision === null ? null : round(result.precision),
    recall: result.recall === null ? null : round(result.recall),
    f1: result.f1 === null ? null : round(result.f1),
  };
}

const dataset = datasetSchema.parse(JSON.parse(await readFile(DATASET, "utf8")));
const embedder = new HashingEmbedder();
const scored = scorePairs(dataset.pairs, embedder);
const atDefault = evaluateAt(scored, DEFAULT_SEMANTIC_THRESHOLD);
const results = sweep(scored, THRESHOLDS);

console.log(
  `Conjunto: ${DATASET}, ${scored.length} pares (${scored.filter((pair) => pair.same).length} equivalentes).`,
);
console.log(`Embedder: HashingEmbedder de ${embedder.dimensions} dimensoes.\n`);
console.log("| Limiar | Precisão | Recall | F1 | Acertos corretos | Acertos indevidos | Paráfrases perdidas |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const row of results) {
  const mark = row.threshold === DEFAULT_SEMANTIC_THRESHOLD ? " (padrão)" : "";
  console.log(
    `| ${row.threshold.toFixed(2).replace(".", ",")}${mark} | ${pct(row.precision)} | ${pct(row.recall)} | ${pct(row.f1)} | ${row.truePositives} | ${row.falsePositives} | ${row.falseNegatives} |`,
  );
}
console.log(`\nNo limiar padrão (${DEFAULT_SEMANTIC_THRESHOLD}), por tipo de par:\n`);
console.log("| Tipo | Deveria acertar | Pares | Cache acertou | Decisões erradas |");
console.log("| --- | --- | --- | --- | --- |");
for (const [kind, tally] of Object.entries(atDefault.byKind)) {
  const same = scored.find((pair) => pair.kind === kind)?.same ? "sim" : "não";
  console.log(`| ${kind} | ${same} | ${tally.total} | ${tally.hits} | ${tally.wrong} |`);
}

const output = process.env.EVAL_OUTPUT;
if (output) {
  const report = {
    dataset: DATASET,
    pairs: scored.length,
    embedder: { name: "HashingEmbedder", dimensions: embedder.dimensions },
    defaultThreshold: DEFAULT_SEMANTIC_THRESHOLD,
    atDefault: roundResult(atDefault),
    sweep: results.map(roundResult),
    scores: scored.map((pair) => ({ id: pair.id, same: pair.same, score: round(pair.score) })),
  };
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nRelatorio gravado em ${output}.`);
}
