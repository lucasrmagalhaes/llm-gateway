import type { CatalogModel } from "./types.js";

/**
 * Precos de referencia por 1 milhao de tokens, para estimar custo e economia.
 * Nao e uma fatura do provedor. Ajuste os numeros quando a tabela publica mudar.
 * Fontes usadas como ponto de partida (lista publica, sujeita a mudanca):
 * gpt-4o-mini 0.15 / 0.60, gemini-2.0-flash 0.10 / 0.40,
 * claude-3-5-haiku 0.80 / 4.00, llama-3.3-70b na Groq 0.59 / 0.79.
 * O mock tem preco proprio para o benchmark local fechar a conta sem chave.
 */
export const CATALOG: CatalogModel[] = [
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

const BY_ID = new Map(CATALOG.map((model) => [model.id, model]));

export function getModel(id: string): CatalogModel | undefined {
  return BY_ID.get(id);
}

export function listConcreteModels(): CatalogModel[] {
  return CATALOG.filter((model) => model.provider !== "virtual");
}
