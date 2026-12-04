import { readFileSync } from "node:fs";
import { z } from "zod";
import type { CatalogModel } from "./types.js";

/**
 * Precos de referencia por 1 milhao de tokens, para estimar custo e economia.
 * Nao e uma fatura do provedor. Para corrigir um id ou um preco sem mexer no codigo,
 * use GATEWAY_CATALOG_FILE (veja loadCatalog e catalog.example.json).
 * Fontes usadas como ponto de partida (lista publica, sujeita a mudanca):
 * gpt-4o-mini 0.15 / 0.60, gemini-2.0-flash 0.10 / 0.40,
 * claude-3-5-haiku 0.80 / 4.00, llama-3.3-70b na Groq 0.59 / 0.79.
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
    id: "gpt-4o-mini",
    provider: "openai",
    upstreamModel: "gpt-4o-mini",
    inputPerMillion: 0.15,
    outputPerMillion: 0.6,
    fallbacks: ["gemini-2.0-flash", "llama-3.3-70b", "claude-3-5-haiku", "mock"],
    description: "OpenAI, com fallback para Gemini, Groq, Anthropic e mock.",
  },
  {
    id: "claude-3-5-haiku",
    provider: "anthropic",
    upstreamModel: "claude-3-5-haiku-latest",
    inputPerMillion: 0.8,
    outputPerMillion: 4,
    fallbacks: ["gpt-4o-mini", "gemini-2.0-flash", "mock"],
    description: "Anthropic Messages API.",
  },
  {
    id: "gemini-2.0-flash",
    provider: "gemini",
    upstreamModel: "gemini-2.0-flash",
    inputPerMillion: 0.1,
    outputPerMillion: 0.4,
    fallbacks: ["gpt-4o-mini", "llama-3.3-70b", "mock"],
    description: "Google Gemini generateContent.",
  },
  {
    id: "llama-3.3-70b",
    provider: "groq",
    upstreamModel: "llama-3.3-70b-versatile",
    inputPerMillion: 0.59,
    outputPerMillion: 0.79,
    fallbacks: ["gemini-2.0-flash", "gpt-4o-mini", "mock"],
    description: "Groq, API compativel com OpenAI.",
  },
  {
    id: "auto",
    provider: "virtual",
    upstreamModel: "auto",
    inputPerMillion: 0,
    outputPerMillion: 0,
    fallbacks: ["gemini-2.0-flash", "llama-3.3-70b", "gpt-4o-mini", "claude-3-5-haiku", "mock"],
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
