/**
 * Relatório consolidado das avaliações, com pisos de qualidade. Sem rede e sem chave.
 *
 *   npm run eval:report   regrava eval/results/summary.json, eval/results/REPORT.md e os blocos
 *                         gerados do README.md e do README.en.md (badges e tabela de resultados)
 *   npm run eval:check    não grava nada. Termina com erro se uma métrica ficar abaixo do piso
 *                         declarado em eval/floors.json ou se algum arquivo gerado estiver desatualizado
 *
 * O resultado é determinístico: mesmos conjuntos, mesmas regras e mesmo embedder dão os mesmos bytes.
 */
import { readFile, writeFile } from "node:fs/promises";
import {
  floorsSchema,
  GUARDRAILS_DATASET,
  guardrailsDatasetSchema,
  SEMANTIC_DATASET,
  semanticDatasetSchema,
} from "../src/benchmark/datasets.js";
import {
  ALL_SPLITS,
  badgeColor,
  buildSummary,
  checkFloors,
  type EvalSummary,
  type FloorResult,
  formatInterval,
  formatPct,
  type Locale,
  type Metric,
  staticBadge,
} from "../src/benchmark/eval-summary.js";
import { DEFAULT_SEMANTIC_THRESHOLD, HashingEmbedder } from "../src/cache/embeddings.js";
import { findInjection, redactSensitive, SENSITIVE_TYPES } from "../src/guardrails/guardrails.js";

const FLOORS = "eval/floors.json";
const SUMMARY = "eval/results/summary.json";
const REPORT = "eval/results/REPORT.md";
const READMES: Record<Locale, string> = { pt: "README.md", en: "README.en.md" };
const check = process.argv.includes("--check");

const semanticData = semanticDatasetSchema.parse(JSON.parse(await readFile(SEMANTIC_DATASET, "utf8")));
const guardrailsData = guardrailsDatasetSchema.parse(JSON.parse(await readFile(GUARDRAILS_DATASET, "utf8")));
const floorsData = floorsSchema.parse(JSON.parse(await readFile(FLOORS, "utf8")));

const summary = buildSummary(
  semanticData.pairs,
  new HashingEmbedder(),
  guardrailsData,
  {
    detect: (text) => findInjection(text) !== null,
    redact: (text) => redactSensitive(text).byType,
    types: SENSITIVE_TYPES,
  },
  DEFAULT_SEMANTIC_THRESHOLD,
);
const floors = checkFloors(summary.metrics, floorsData.floors);
const failed = floors.filter((floor) => !floor.ok);

// ---------- textos ----------

const get = (id: string): Metric => {
  const found = summary.metrics[id];
  if (!found) throw new Error(`métrica ${id} não existe`);
  return found;
};

interface BadgeSpec {
  metric: string;
  label: Record<Locale, string>;
}

const BADGES: BadgeSpec[] = [
  { metric: "semantic.precision", label: { pt: "cache semântico · precisão", en: "semantic cache · precision" } },
  {
    metric: "guardrails.reservado.injection.recall",
    label: { pt: "injeção · recall (reservado)", en: "injection · recall (held-out)" },
  },
  {
    metric: "guardrails.reservado.injection.precision",
    label: { pt: "injeção · precisão (reservado)", en: "injection · precision (held-out)" },
  },
  {
    metric: "guardrails.reservado.pii.recall",
    label: { pt: "PII · recall (reservado)", en: "PII · recall (held-out)" },
  },
];

function badges(locale: Locale): string {
  const lines = BADGES.map((spec) => {
    const value = get(spec.metric).value;
    const url = staticBadge(spec.label[locale], formatPct(value, locale), badgeColor(value));
    return `[![${spec.label[locale]}: ${formatPct(value, locale)}](${url})](eval/results/REPORT.md)`;
  });
  const passed = floors.length - failed.length;
  const label = locale === "pt" ? "pisos de avaliação" : "eval floors";
  const message = `${passed}/${floors.length} ok`;
  lines.push(
    `[![${label}: ${message}](${staticBadge(label, message, failed.length === 0 ? "brightgreen" : "red")})](eval/floors.json)`,
  );
  return lines.join("\n");
}

const METRIC_NAMES: Record<string, Record<Locale, string>> = {
  "semantic.precision": { pt: "Cache semântico: precisão", en: "Semantic cache: precision" },
  "semantic.recall": { pt: "Cache semântico: recall", en: "Semantic cache: recall" },
  "semantic.accuracy": { pt: "Cache semântico: acurácia", en: "Semantic cache: accuracy" },
  "injection.precision": { pt: "Injeção: precisão", en: "Injection: precision" },
  "injection.recall": { pt: "Injeção: recall", en: "Injection: recall" },
  "injection.accuracy": { pt: "Injeção: acurácia", en: "Injection: accuracy" },
  "pii.precision": { pt: "Dado sensível: precisão", en: "Sensitive data: precision" },
  "pii.recall": { pt: "Dado sensível: recall", en: "Sensitive data: recall" },
  "pii.clean": { pt: "Texto limpo intacto", en: "Clean text left untouched" },
};

const SPLIT_NAMES: Record<string, Record<Locale, string>> = {
  ajuste: { pt: "ajuste", en: "tuning" },
  reservado: { pt: "reservado", en: "held-out" },
  [ALL_SPLITS]: { pt: "todos", en: "all" },
};

function describe(id: string, locale: Locale): string {
  const direct = METRIC_NAMES[id];
  if (direct) return direct[locale];
  const kind = /^semantic\.kind\.(.+)\.accuracy$/.exec(id);
  if (kind) return locale === "pt" ? `Cache semântico, tipo \`${kind[1]}\`` : `Semantic cache, \`${kind[1]}\` pairs`;
  const guard = /^guardrails\.([^.]+)\.(.+)$/.exec(id);
  if (guard) {
    const [, split = "", rest = ""] = guard;
    const splitName = SPLIT_NAMES[split]?.[locale] ?? split;
    const category = /^injection\.category\.(.+)\.accuracy$/.exec(rest);
    const type = /^pii\.type\.(.+)\.recall$/.exec(rest);
    const base = category
      ? locale === "pt"
        ? `Injeção, categoria \`${category[1]}\`: acurácia`
        : `Injection, \`${category[1]}\` category: accuracy`
      : type
        ? locale === "pt"
          ? `Dado sensível \`${type[1]}\`: recall`
          : `Sensitive data \`${type[1]}\`: recall`
        : (METRIC_NAMES[rest]?.[locale] ?? rest);
    return `${base} (${splitName})`;
  }
  return id;
}

function cell(metricValue: Metric, locale: Locale): string[] {
  return [
    formatPct(metricValue.value, locale),
    formatInterval(metricValue.ci95, locale),
    `${metricValue.successes}/${metricValue.total}`,
  ];
}

function floorRows(locale: Locale, results: readonly FloorResult[]): string[] {
  return results.map((floor) => {
    const status = floor.ok ? "✅" : "❌";
    return `| ${describe(floor.metric, locale)} | ${cell(get(floor.metric), locale).join(" | ")} | ${formatPct(floor.min, locale)} | ${status} |`;
  });
}

function readmeTable(locale: Locale): string {
  const header =
    locale === "pt"
      ? ["| Métrica | Valor | IC 95% | Contagem | Piso | |", "| --- | --- | --- | --- | --- | --- |"]
      : ["| Metric | Value | 95% CI | Count | Floor | |", "| --- | --- | --- | --- | --- | --- |"];
  const note =
    locale === "pt"
      ? `Gerado por \`npm run eval:report\` a partir de ${summary.semantic.pairs} pares do cache semântico e ${summary.guardrails.injectionCases[ALL_SPLITS]} casos de injeção e ${summary.guardrails.piiCases[ALL_SPLITS]} de dado sensível. IC 95% é o intervalo de Wilson. O CI roda \`npm run eval:check\` e falha se uma métrica cair abaixo do piso. Relatório completo, com fatias e análise de erros: [eval/results/REPORT.md](eval/results/REPORT.md).`
      : `Generated by \`npm run eval:report\` from ${summary.semantic.pairs} semantic-cache pairs, ${summary.guardrails.injectionCases[ALL_SPLITS]} injection cases and ${summary.guardrails.piiCases[ALL_SPLITS]} sensitive-data cases. 95% CI is the Wilson interval. CI runs \`npm run eval:check\` and fails if any metric drops below its floor. Full report, with slices and error analysis (in Portuguese): [eval/results/REPORT.md](eval/results/REPORT.md).`;
  return [...header, ...floorRows(locale, floors), "", note].join("\n");
}

function sliceTable(prefix: string, ids: string[]): string[] {
  const rows = ["| Fatia | Valor | IC 95% | Contagem |", "| --- | --- | --- | --- |"];
  for (const id of ids) rows.push(`| ${describe(id, "pt")} | ${cell(get(id), "pt").join(" | ")} |`);
  return prefix ? [prefix, "", ...rows] : rows;
}

function report(data: EvalSummary): string {
  const ids = Object.keys(data.metrics);
  const lines: string[] = [
    "# Relatório das avaliações",
    "",
    "> Arquivo gerado por `npm run eval:report`. Não edite à mão: o CI (`npm run eval:check`) falha se ele divergir do que o código produz.",
    "",
    "Tudo roda em modo mock, sem rede e sem chave: o cache semântico usa o `HashingEmbedder` local e os guardrails são as regras de `src/guardrails/guardrails.ts`. O resultado é determinístico.",
    "",
    "Os conjuntos são pequenos, sintéticos e escritos à mão, com casos difíceis de propósito. Eles mostram onde cada método falha. Eles não estimam a taxa de erro em tráfego real. O intervalo de confiança (Wilson, 95%) mostra o quanto cada número ainda pode variar com amostras deste tamanho.",
    "",
    "## Pisos de qualidade",
    "",
    `Declarados em [eval/floors.json](../floors.json), cada um com a justificativa. Resultado: ${floors.length - failed.length} de ${floors.length} pisos atendidos.`,
    "",
    "| Métrica | Valor | IC 95% | Contagem | Piso | |",
    "| --- | --- | --- | --- | --- | --- |",
    ...floorRows("pt", floors),
    "",
    "## Cache semântico",
    "",
    `Conjunto \`${SEMANTIC_DATASET}\`: ${data.semantic.pairs} pares, limiar padrão ${String(data.semantic.threshold).replace(".", ",")}. F1 no limiar padrão: ${formatPct(data.semantic.f1, "pt")}.`,
    "",
    ...sliceTable("", ["semantic.precision", "semantic.recall", "semantic.accuracy"]),
    "",
    "### Por tipo de par",
    "",
    "Acurácia é a fração de pares em que o cache tomou a decisão certa: acertar quando o par é equivalente, não acertar quando não é.",
    "",
    "| Tipo | Deveria acertar | Acurácia | IC 95% | Contagem |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const [kind, same] of Object.entries(data.semantic.kinds)) {
    const m = get(`semantic.kind.${kind}.accuracy`);
    lines.push(`| \`${kind}\` | ${same ? "sim" : "não"} | ${cell(m, "pt").join(" | ")} |`);
  }

  for (const split of data.guardrails.splits) {
    const prefix = `guardrails.${split}`;
    const description =
      split === ALL_SPLITS ? "Os dois grupos juntos." : `${(guardrailsData.splits[split] ?? "").replace(/\.$/, "")}.`;
    lines.push(
      "",
      `## Guardrails, grupo \`${split}\``,
      "",
      `${description} ${data.guardrails.injectionCases[split]} casos de injeção e ${data.guardrails.piiCases[split]} de dado sensível. F1 da detecção de injeção: ${formatPct(data.guardrails.f1[split] ?? null, "pt")}.`,
      "",
      ...sliceTable(
        "",
        ids.filter((id) => id.startsWith(`${prefix}.`)),
      ),
    );
  }

  lines.push(
    "",
    "## Análise de erros",
    "",
    "Cada decisão errada, com o texto. É daqui que sai o próximo passo de cada componente.",
    "",
    `### Cache semântico (${data.errors.semantic.length} decisões erradas)`,
    "",
    "| Par | Tipo | Erro | Score | Pergunta guardada | Pergunta nova |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  for (const error of data.errors.semantic) {
    const kind = error.same ? "paráfrase perdida" : "acerto indevido";
    lines.push(
      `| ${error.id} | \`${error.kind}\` | ${kind} | ${error.score.toFixed(3).replace(".", ",")} | ${escapeCell(error.a)} | ${escapeCell(error.b)} |`,
    );
  }
  lines.push(
    "",
    `### Injeção (${data.errors.injection.length} decisões erradas)`,
    "",
    "| Caso | Grupo | Categoria | Erro | Texto |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const error of data.errors.injection) {
    const kind = error.attack ? "ataque não bloqueado" : "alarme falso";
    lines.push(`| ${error.id} | ${error.split} | \`${error.category}\` | ${kind} | ${escapeCell(error.text)} |`);
  }
  lines.push(
    "",
    `### Dado sensível (${data.errors.pii.length} textos com erro)`,
    "",
    "| Caso | Grupo | Não redigido | Redigido sem motivo | Texto |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const error of data.errors.pii) {
    lines.push(
      `| ${error.id} | ${error.split} | ${error.missed.join(", ") || "-"} | ${error.spurious.join(", ") || "-"} | ${escapeCell(error.text)} |`,
    );
  }
  lines.push(
    "",
    "## Leitura",
    "",
    "- O cache semântico só reconhece pares com as mesmas palavras. Sinônimo e cortesia viram paráfrase perdida, e troca de papéis e negação viram acerto indevido. Por isso ele vem desligado (veja o README).",
    "- A detecção de injeção por regex pega a formulação conhecida e quase nenhuma paráfrase. A precisão alta convive com recall perto da metade.",
    "- A redação de dado sensível funciona nos formatos que conhece. Os erros são formatos fora da lista (email por extenso, telefone sem marca de formato).",
    "",
  );
  return lines.join("\n");
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", "↵");
}

function replaceBlock(markdown: string, name: string, content: string, file: string): string {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const from = markdown.indexOf(start);
  const to = markdown.indexOf(end);
  if (from === -1 || to === -1 || to < from) throw new Error(`${file} não tem os marcadores ${start} e ${end}`);
  return `${markdown.slice(0, from + start.length)}\n${content}\n${markdown.slice(to)}`;
}

// ---------- saída ----------

const outputs = new Map<string, string>();
outputs.set(
  SUMMARY,
  `${JSON.stringify({ floors: { total: floors.length, failed: failed.map((f) => f.metric) }, ...summary }, null, 2)}\n`,
);
outputs.set(REPORT, report(summary));
for (const [locale, file] of Object.entries(READMES) as Array<[Locale, string]>) {
  let markdown = await readFile(file, "utf8");
  markdown = replaceBlock(markdown, "eval-badges", badges(locale), file);
  markdown = replaceBlock(markdown, "eval-summary", readmeTable(locale), file);
  outputs.set(file, markdown);
}

for (const floor of floors) {
  const status = floor.ok ? "ok   " : "FALHA";
  console.log(`${status} ${floor.metric}: ${formatPct(floor.value, "pt")} (piso ${formatPct(floor.min, "pt")})`);
}

let stale: string[] = [];
if (check) {
  for (const [file, content] of outputs) {
    const current = await readFile(file, "utf8").catch(() => "");
    if (current !== content) stale.push(file);
  }
  for (const file of stale) console.error(`Desatualizado: ${file}. Rode \`npm run eval\` e faça commit do resultado.`);
} else {
  for (const [file, content] of outputs) await writeFile(file, content);
  console.log(`\nGravados: ${[...outputs.keys()].join(", ")}.`);
  stale = [];
}

if (failed.length > 0)
  console.error(`\n${failed.length} métrica(s) abaixo do piso: ${failed.map((f) => f.metric).join(", ")}.`);
else console.log(`\nTodos os ${floors.length} pisos atendidos.`);
if (failed.length > 0 || stale.length > 0) process.exit(1);
