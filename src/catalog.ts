import { readFileSync } from "node:fs";
import { z } from "zod";
import type { CatalogModel } from "./types.js";

/**
 * Precos de referencia por 1 milhao de tokens, para estimar custo e economia.
 * Nao e uma fatura do provedor. Para corrigir um id ou um preco sem mexer no codigo,
 * use GATEWAY_CATALOG_FILE (veja loadCatalog e catalog.example.json).
 * IDs e precos conferidos na documentacao de cada provedor em 2026-12-23, sem chamada real:
 * gpt-6-luna 0.10 / 0.50, claude-haiku-5-5 0.10 / 0.50, gemini-3.5-flash-lite 0.30 / 2.50,
 * openai/gpt-oss-120b na Groq 0.33 / 0.71. OpenAI e Anthropic cobram mais em prompts longos,
 * e essa faixa nao entra na estimativa.
 * Nos modelos que raciocinam, os tokens de raciocinio contam no limite de saida. Por isso o
 * catalogo desliga ou reduz o raciocinio, e o limite padrao de 256 sobra para a resposta.
 * O mock tem preco proprio para o benchmark local fechar a conta sem chave.
 */
export const DEFAULT_CATALOG: readonly CatalogModel[] = [
  {
    id: "mock",
    provider: "mock",
    upstreamModel: "mock-1",
    inputPerMillion: 0.5,
    outputPerMillion: 1.5,
    fallbacks: [],
    description: "Provedor local deterministico, sem rede e sem chave.",
  },
  {
    id: "mock-fail",
    provider: "mock",
    upstreamModel: "mock-fail",
    inputPerMillion: 0.5,
    outputPerMillion: 1.5,
    fallbacks: ["mock"],
    description: "Sempre falha. Serve para exercitar fallback e disjuntor.",
  },
  {
    id: "gpt-6-luna",
    provider: "openai",
    upstreamModel: "gpt-6-luna",
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    fallbacks: ["gemini-3.5-flash-lite", "gpt-oss-120b", "claude-haiku-5-5", "mock"],
    description: "OpenAI, com fallback para Gemini, Groq, Anthropic e mock.",
    // Com raciocinio ligado, o modelo recusa temperature.
    upstreamParams: { reasoning_effort: "none" },
  },
  {
    id: "claude-haiku-5-5",
    provider: "anthropic",
    upstreamModel: "claude-haiku-5-5",
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    fallbacks: ["gpt-6-luna", "gemini-3.5-flash-lite", "mock"],
    description: "Anthropic Messages API.",
    acceptsTemperature: false,
    upstreamParams: { thinking: { type: "disabled" } },
  },
  {
    id: "gemini-3.5-flash-lite",
    provider: "gemini",
    upstreamModel: "gemini-3.5-flash-lite",
    inputPerMillion: 0.3,
    outputPerMillion: 2.5,
    fallbacks: ["gpt-6-luna", "gpt-oss-120b", "mock"],
    description: "Google Gemini generateContent.",
    // temperature e top_p estao obsoletos nesse modelo, e o provedor os ignora.
    acceptsTemperature: false,
  },
  {
    id: "gpt-oss-120b",
    provider: "groq",
    upstreamModel: "openai/gpt-oss-120b",
    inputPerMillion: 0.33,
    outputPerMillion: 0.71,
    fallbacks: ["gemini-3.5-flash-lite", "gpt-6-luna", "mock"],
    description: "Groq, API compativel com OpenAI.",
    upstreamParams: { reasoning_effort: "low" },
  },
  {
    id: "auto",
    provider: "virtual",
    upstreamModel: "auto",
    inputPerMillion: 0,
    outputPerMillion: 0,
    fallbacks: ["gemini-3.5-flash-lite", "gpt-oss-120b", "gpt-6-luna", "claude-haiku-5-5", "mock"],
    description: "Escolhe o primeiro provedor configurado e saudavel, mock por ultimo.",
  },
];

const PROVIDERS = ["openai", "anthropic", "gemini", "groq", "mock", "virtual"] as const;

const modelSchema = z.strictObject({
  id: z.string().min(1),
  provider: z.enum(PROVIDERS),
  upstreamModel: z.string().min(1),
  inputPerMillion: z.number().min(0),
  outputPerMillion: z.number().min(0),
  fallbacks: z.array(z.string().min(1)).default([]),
  description: z.string().default(""),
  acceptsTemperature: z.boolean().optional(),
  upstreamParams: z.record(z.string(), z.unknown()).optional(),
});

/** Tabela de modelos em uso por uma instância do gateway. */
export class Catalog {
  private readonly byId: Map<string, CatalogModel>;

  constructor(models: readonly CatalogModel[] = DEFAULT_CATALOG) {
    this.byId = new Map(models.map((model) => [model.id, model]));
    for (const model of models) {
      for (const fallback of model.fallbacks) {
        if (fallback === model.id) throw new Error(`O modelo ${model.id} lista a si mesmo como reserva.`);
        if (!this.byId.has(fallback)) {
          throw new Error(`O modelo ${model.id} aponta para a reserva ${fallback}, que nao existe no catalogo.`);
        }
      }
    }
  }

  get(id: string): CatalogModel | undefined {
    return this.byId.get(id);
  }

  list(): CatalogModel[] {
    return [...this.byId.values()];
  }
}

/**
 * Monta o catálogo. Sem arquivo, vale a tabela padrão.
 * Com GATEWAY_CATALOG_FILE, o arquivo JSON (uma lista de modelos) é somado à tabela padrão:
 * um id que já existe substitui a entrada, um id novo é acrescentado. Assim dá para corrigir o id
 * ou o preço de um modelo, ou cadastrar um novo, sem mexer no código.
 */
export function loadCatalog(file: string): Catalog {
  if (!file) return new Catalog();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Nao foi possivel ler o catalogo em ${file}: ${error instanceof Error ? error.message : error}`);
  }
  const result = z.array(modelSchema).safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Catalogo invalido em ${file}: ${issue?.path.join(".")} ${issue?.message}`);
  }
  const merged = new Map(DEFAULT_CATALOG.map((model) => [model.id, model]));
  for (const model of result.data) merged.set(model.id, model);
  return new Catalog([...merged.values()]);
}
