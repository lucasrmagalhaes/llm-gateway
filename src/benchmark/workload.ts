import { cosine, DEFAULT_SEMANTIC_THRESHOLD, HashingEmbedder } from "../cache/embeddings.js";

export type RequestKind = "primeira" | "exata" | "parafrase" | "unica";

export interface WorkItem {
  kind: RequestKind;
  questionId: string | null;
  prompt: string;
  /** Textos cuja resposta ainda é a mesma pergunta. Vazio quando a pergunta é inédita. */
  sameQuestion: string[];
}

export interface Workload {
  total: number;
  serial: WorkItem[];
  burst: WorkItem[];
  counts: Record<RequestKind, number>;
}

interface HotQuestion {
  id: string;
  canonical: string;
  paraphrase: string;
}

/**
 * Perguntas do conjunto quente. A paráfrase só muda a ordem das palavras.
 * Os textos são distintos de propósito, para uma não servir de resposta da outra.
 */
export const HOT_QUESTIONS: readonly HotQuestion[] = [
  {
    id: "q01",
    canonical: "explique em uma frase o que e um circuit breaker",
    paraphrase: "em uma frase explique o que e um circuit breaker",
  },
  {
    id: "q02",
    canonical: "como o cache semantico reduz custo de llm",
    paraphrase: "como reduz custo de llm o cache semantico",
  },
  {
    id: "q03",
    canonical: "liste vantagens de um gateway de modelos",
    paraphrase: "liste de um gateway de modelos as vantagens",
  },
  {
    id: "q04",
    canonical: "qual a diferenca entre cache exato e cache semantico",
    paraphrase: "qual a diferenca entre cache semantico e cache exato",
  },
  {
    id: "q05",
    canonical: "por que observar latencia e custo de cada provedor",
    paraphrase: "por que observar custo e latencia de cada provedor",
  },
  {
    id: "q06",
    canonical: "quando o disjuntor abre apos falhas consecutivas",
    paraphrase: "quando apos falhas consecutivas o disjuntor abre",
  },
  {
    id: "q07",
    canonical: "a cota diaria impede gasto acima do orcamento",
    paraphrase: "impede gasto acima do orcamento a cota diaria",
  },
  {
    id: "q08",
    canonical: "guardrails redactam email cpf e cartao antes do provedor",
    paraphrase: "guardrails redactam cpf email e cartao antes do provedor",
  },
  {
    id: "q09",
    canonical: "a fila de retentativa usa jitter para evitar rajada",
    paraphrase: "para evitar rajada a fila de retentativa usa jitter",
  },
  {
    id: "q10",
    canonical: "o painel mostra tokens de entrada e de saida",
    paraphrase: "tokens de entrada e de saida o painel mostra",
  },
  {
    id: "q11",
    canonical: "cada time recebe uma chave de api propria",
    paraphrase: "uma chave de api propria cada time recebe",
  },
  {
    id: "q12",
    canonical: "temperatura zero deixa a resposta mais estavel",
    paraphrase: "a resposta mais estavel temperatura zero deixa",
  },
  {
    id: "q13",
    canonical: "o timeout do upstream evita espera infinita",
    paraphrase: "evita espera infinita o timeout do upstream",
  },
  {
    id: "q14",
    canonical: "o modelo mock serve o teste de carga local",
    paraphrase: "o teste de carga local o modelo mock serve",
  },
  {
    id: "q15",
    canonical: "o fallback entra quando o circuito esta aberto",
    paraphrase: "quando o circuito esta aberto o fallback entra",
  },
  {
    id: "q16",
    canonical: "a redacao troca dado sensivel por um marcador",
    paraphrase: "por um marcador a redacao troca dado sensivel",
  },
  {
    id: "q17",
    canonical: "o percentil p95 usa a amostra ordenada da janela",
    paraphrase: "a amostra ordenada da janela o percentil p95 usa",
  },
  {
    id: "q18",
    canonical: "redis guarda a cota compartilhada entre processos",
    paraphrase: "entre processos redis guarda a cota compartilhada",
  },
  {
    id: "q19",
    canonical: "pedido longo demais e recusado pelo limite de caracteres",
    paraphrase: "pelo limite de caracteres pedido longo demais e recusado",
  },
  {
    id: "q20",
    canonical: "o trace registra modelo provedor e custo sem o texto",
    paraphrase: "sem o texto o trace registra modelo provedor e custo",
  },
];

/** Pergunta diferente que reaproveita palavras do conjunto quente. É aqui que um falso positivo apareceria. */
export const NEAR_MISS_PROMPTS: readonly string[] = [
  "explique em uma frase o que e um balanceador de carga",
  "liste vantagens de um banco relacional",
  "por que observar latencia de uma consulta sql",
  "quando o disjuntor fecha depois de um sucesso",
  "a cota mensal avisa antes de estourar o alerta",
  "guardrails bloqueiam spam e insulto no chat",
  "qual a diferenca entre redis e um arquivo local",
  "como o cache do navegador reduz custo de banda",
  "o painel mostra usuarios ativos e sessoes",
  "cada time recebe um plantao de suporte semanal",
  "temperatura alta deixa o texto mais criativo",
  "o timeout da interface evita clique duplo",
];

// Quatro listas com tamanhos primos entre si (13, 11, 9 e 7): o índice gera 9009 combinações sem repetir.
// Duas perguntas quaisquer diferem em pelo menos uma palavra e não compartilham molde fixo,
// então ficam abaixo do limiar entre si. O teste confere isso par a par.
const UNIQUE_VERBS = [
  "explique",
  "resuma",
  "descreva",
  "compare",
  "liste",
  "traduza",
  "classifique",
  "corrija",
  "avalie",
  "planeje",
  "simplifique",
  "ilustre",
  "revise",
];
const UNIQUE_TOPICS = [
  "fotossintese",
  "violino",
  "maratona",
  "vulcao",
  "xadrez",
  "ponte",
  "tecido",
  "planeta",
  "horta",
  "bussola",
  "ceramica",
];
const UNIQUE_AUDIENCES = [
  "iniciantes",
  "especialistas",
  "criancas",
  "jornalistas",
  "engenheiros",
  "medicos",
  "turistas",
  "professores",
  "atletas",
];
const UNIQUE_STYLES = ["resumido", "detalhado", "formal", "informal", "tecnico", "poetico", "historico"];

export const UNIQUE_PROMPT_SPACE =
  UNIQUE_VERBS.length * UNIQUE_TOPICS.length * UNIQUE_AUDIENCES.length * UNIQUE_STYLES.length;

export function uniquePrompt(index: number): string {
  const pick = (list: readonly string[]) => list[index % list.length] ?? "";
  return `${pick(UNIQUE_VERBS)} ${pick(UNIQUE_TOPICS)} para ${pick(UNIQUE_AUDIENCES)} ${pick(UNIQUE_STYLES)}`;
}

export function buildWorkload(total: number): Workload {
  if (!Number.isInteger(total) || total < 50) {
    throw new Error("A carga precisa de pelo menos 50 pedidos inteiros.");
  }
  const exactCount = Math.round(total * 0.4);
  const paraphraseCount = Math.round(total * 0.2);
  const otherCount = total - exactCount - paraphraseCount;
  const hotCount = Math.min(HOT_QUESTIONS.length, Math.max(1, Math.floor(otherCount / 2)));
  const oneOffCount = otherCount - hotCount;
  if (oneOffCount < 0) {
    throw new Error("Nao coube o conjunto quente nesta quantidade de pedidos.");
  }
  if (oneOffCount > UNIQUE_PROMPT_SPACE) {
    throw new Error(`A carga pede ${oneOffCount} perguntas ineditas e o gerador so tem ${UNIQUE_PROMPT_SPACE}.`);
  }

  const hot = HOT_QUESTIONS.slice(0, hotCount);
  const serial: WorkItem[] = hot.map((question) => ({
    kind: "primeira",
    questionId: question.id,
    prompt: question.canonical,
    sameQuestion: [question.canonical, question.paraphrase],
  }));

  const exact: WorkItem[] = Array.from({ length: exactCount }, (_, index) => {
    const question = hot[index % hot.length];
    if (!question) throw new Error("Conjunto quente vazio.");
    return {
      kind: "exata" as const,
      questionId: question.id,
      prompt: question.canonical,
      sameQuestion: [question.canonical, question.paraphrase],
    };
  });

  const paraphrases: WorkItem[] = Array.from({ length: paraphraseCount }, (_, index) => {
    const question = hot[index % hot.length];
    if (!question) throw new Error("Conjunto quente vazio.");
    return {
      kind: "parafrase" as const,
      questionId: question.id,
      prompt: question.paraphrase,
      sameQuestion: [question.canonical, question.paraphrase],
    };
  });

  const uniques: WorkItem[] = Array.from({ length: oneOffCount }, (_, index) => ({
    kind: "unica" as const,
    questionId: null,
    prompt: index < NEAR_MISS_PROMPTS.length ? (NEAR_MISS_PROMPTS[index] as string) : uniquePrompt(index),
    sameQuestion: [],
  }));

  return {
    total,
    serial,
    burst: interleave(exact, paraphrases, uniques),
    counts: {
      primeira: serial.length,
      exata: exact.length,
      parafrase: paraphrases.length,
      unica: uniques.length,
    },
  };
}

function interleave(exact: WorkItem[], paraphrases: WorkItem[], uniques: WorkItem[]): WorkItem[] {
  const queues: Record<"exata" | "parafrase" | "unica", WorkItem[]> = {
    exata: [...exact],
    parafrase: [...paraphrases],
    unica: [...uniques],
  };
  const pattern: Array<keyof typeof queues> = [
    "exata",
    "exata",
    "unica",
    "parafrase",
    "unica",
    "exata",
    "unica",
    "exata",
    "parafrase",
    "unica",
  ];
  const total = exact.length + paraphrases.length + uniques.length;
  const out: WorkItem[] = [];
  let cursor = 0;
  while (out.length < total) {
    const preferred = pattern[cursor % pattern.length] ?? "exata";
    cursor += 1;
    const kind =
      queues[preferred].length > 0
        ? preferred
        : (Object.keys(queues) as Array<keyof typeof queues>).find((name) => queues[name].length > 0);
    if (!kind) break;
    const next = queues[kind].shift();
    if (next) out.push(next);
  }
  return out;
}

export interface SimilarityReport {
  threshold: number;
  minParaphrase: number;
  maxCrossQuestion: number;
  maxNearMiss: number;
  maxUnique: number;
  /** Maior semelhança entre duas perguntas inéditas diferentes. Acima do limiar, uma serviria de resposta da outra. */
  maxUniquePair: number;
}

/** Checagem offline do embedder, antes da carga. Não substitui a contagem de falsos positivos no tráfego. */
export function inspectWorkload(workload: Workload, embedder = new HashingEmbedder()): SimilarityReport {
  const canonicals = workload.serial.map((item) => item.prompt);
  const paraphrases = workload.burst.filter((item) => item.kind === "parafrase");
  const vectors = new Map<string, Float32Array>();
  const embed = (text: string) => {
    const cached = vectors.get(text);
    if (cached) return cached;
    const vector = embedder.embed(text);
    vectors.set(text, vector);
    return vector;
  };

  let minParaphrase = 1;
  for (const item of paraphrases) {
    const canonical = item.sameQuestion[0];
    if (!canonical) continue;
    minParaphrase = Math.min(minParaphrase, cosine(embed(canonical), embed(item.prompt)));
  }

  let maxCrossQuestion = 0;
  for (let i = 0; i < canonicals.length; i += 1) {
    for (let j = i + 1; j < canonicals.length; j += 1) {
      const left = canonicals[i];
      const right = canonicals[j];
      if (!left || !right) continue;
      maxCrossQuestion = Math.max(maxCrossQuestion, cosine(embed(left), embed(right)));
    }
  }

  let maxNearMiss = 0;
  let maxUnique = 0;
  for (const item of workload.burst) {
    if (item.kind !== "unica") continue;
    let best = 0;
    for (const canonical of canonicals) {
      best = Math.max(best, cosine(embed(item.prompt), embed(canonical)));
    }
    if (NEAR_MISS_PROMPTS.includes(item.prompt)) maxNearMiss = Math.max(maxNearMiss, best);
    else maxUnique = Math.max(maxUnique, best);
  }

  const uniques = workload.burst.filter((item) => item.kind === "unica").map((item) => embed(item.prompt));
  let maxUniquePair = 0;
  for (let i = 0; i < uniques.length; i += 1) {
    for (let j = i + 1; j < uniques.length; j += 1) {
      maxUniquePair = Math.max(maxUniquePair, cosine(uniques[i] as Float32Array, uniques[j] as Float32Array));
    }
  }

  return {
    threshold: DEFAULT_SEMANTIC_THRESHOLD,
    minParaphrase,
    maxCrossQuestion,
    maxNearMiss,
    maxUnique,
    maxUniquePair,
  };
}

const MOCK_PREFIX = "Mock mock-1: ";

export function isSemanticFalsePositive(item: WorkItem, cache: string, content: string): boolean {
  if (cache !== "semantic") return false;
  const echoed = content.startsWith(MOCK_PREFIX) ? content.slice(MOCK_PREFIX.length) : content;
  return !item.sameQuestion.includes(echoed);
}
