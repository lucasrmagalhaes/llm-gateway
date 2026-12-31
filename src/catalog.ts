import { readFileSync } from "node:fs";
import { z } from "zod";
import type { CatalogModel } from "./types.js";

/**
 * Precos de referencia por 1 milhao de tokens, para estimar custo e economia.
 * Nao e uma fatura do provedor. Para corrigir um id ou um preco sem mexer no codigo,
 * use GATEWAY_CATALOG_FILE (veja loadCatalog e catalog.example.json).
 * IDs e precos conferidos na documentacao de cada provedor em 2026-12-23, sem chamada real:
 * gpt-6-luna 0.10 / 0.50, gemini-3.5-flash-lite 0.30 / 2.50,
 * openai/gpt-oss-120b na Groq 0.33 / 0.71. OpenAI e Anthropic cobram mais em prompts longos,
 * e essa faixa nao entra na estimativa.
 * deepseek-flash (DeepSeek-V4.1-Flash), conferido em 2026-12-24: a DeepSeek cobra por horario.
 * Entrada sem acerto de cache 0.15 fora do pico e 0.30 no pico; saida 0.60 e 1.20. O pico e
 * 01:00-04:00 e 06:00-10:00 UTC, de segunda a sexta. O catalogo usa o preco de pico, 0.30 / 1.20:
 * a estimativa nunca fica abaixo da fatura e a cota diaria nao estoura por engano. O desconto de
 * acerto de cache da DeepSeek tambem nao entra.
 * claude-sonnet-5-6, conferido em 2026-12-24: 2.00 / 10.00. Ele substitui o claude-haiku-5-5
 * (0.10 / 0.50) nas cadeias de auto e gpt-6-luna. O haiku segue no catalogo como entrada legada,
 * fora dessas cadeias; para voltar a usa-lo no auto, veja catalog.haiku.example.json.
 * Nos modelos que raciocinam, os tokens de raciocinio contam no limite de saida. Por isso o
 * catalogo desliga ou reduz o raciocinio, e o limite padrao de 256 sobra para a resposta.
 * No claude-sonnet-5-6 o thinking nao desliga (disabled, between_tools e budget_tokens dao 400):
 * ele vai adaptativo com effort low, e minOutputTokens sobe o limite enviado a Anthropic para
 * que o raciocinio nao consuma a resposta inteira.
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
    fallbacks: ["gemini-3.5-flash-lite", "gpt-oss-120b", "claude-sonnet-5-6", "deepseek-flash", "mock"],
    description: "OpenAI, com fallback para Gemini, Groq, Anthropic, DeepSeek e mock.",
    // Com raciocinio ligado, o modelo recusa temperature.
    upstreamParams: { reasoning_effort: "none" },
  },
  {
    id: "claude-sonnet-5-6",
    provider: "anthropic",
    upstreamModel: "claude-sonnet-5-6",
    inputPerMillion: 2,
    outputPerMillion: 10,
    fallbacks: ["gpt-6-luna", "gemini-3.5-flash-lite", "deepseek-flash", "mock"],
    description: "Anthropic Messages API. Thinking adaptativo sempre ligado, effort low.",
    // O modelo pode recusar temperature, top_p e top_k. O adaptador tambem os retira.
    acceptsTemperature: false,
    upstreamParams: { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
    // O thinking conta em max_tokens. Com o padrao de 256 a resposta poderia sair vazia.
    minOutputTokens: 2048,
  },
  {
    // Legado: saiu das cadeias de auto e gpt-6-luna, mas continua no catalogo para nao quebrar
    // pedidos com esse id nem catalogos de GATEWAY_CATALOG_FILE que o citam como reserva.
    id: "claude-haiku-5-5",
    provider: "anthropic",
    upstreamModel: "claude-haiku-5-5",
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    fallbacks: ["gpt-6-luna", "gemini-3.5-flash-lite", "deepseek-flash", "mock"],
    description: "Legado. Anthropic Messages API, thinking desligado. Fora das cadeias de auto e gpt-6-luna.",
    acceptsTemperature: false,
    upstreamParams: { thinking: { type: "disabled" } },
  },
  {
    id: "gemini-3.5-flash-lite",
    provider: "gemini",
    upstreamModel: "gemini-3.5-flash-lite",
    inputPerMillion: 0.3,
    outputPerMillion: 2.5,
    fallbacks: ["gpt-6-luna", "gpt-oss-120b", "deepseek-flash", "mock"],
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
    fallbacks: ["gemini-3.5-flash-lite", "gpt-6-luna", "deepseek-flash", "mock"],
    description: "Groq, API compativel com OpenAI.",
    upstreamParams: { reasoning_effort: "low" },
  },
  {
    id: "deepseek-flash",
    provider: "deepseek",
    upstreamModel: "deepseek-flash",
    inputPerMillion: 0.3,
    outputPerMillion: 1.2,
    fallbacks: ["gemini-3.5-flash-lite", "gpt-oss-120b", "gpt-6-luna", "mock"],
    description: "DeepSeek, API compativel com OpenAI. Preco de pico, thinking desligado.",
    // O thinking vem ligado por padrao: ignora temperature e gasta o limite de saida em raciocinio.
    upstreamParams: { thinking: { type: "disabled" } },
  },
  {
    id: "auto",
    provider: "virtual",
    upstreamModel: "auto",
    inputPerMillion: 0,
    outputPerMillion: 0,
    // Barato primeiro: a DeepSeek abre a fila. Sem DEEPSEEK_API_KEY ela e pulada e nada muda.
    fallbacks: ["deepseek-flash", "gemini-3.5-flash-lite", "gpt-oss-120b", "gpt-6-luna", "claude-sonnet-5-6", "mock"],
    description: "Escolhe o primeiro provedor configurado e saudavel, mock por ultimo.",
  },
];

const PROVIDERS = ["openai", "anthropic", "gemini", "groq", "deepseek", "mock", "virtual"] as const;

const modelSchema = z.strictObject({
  id: z.string().min(1),
  provider: z.enum(PROVIDERS),
  upstreamModel: z.string().min(1),
  inputPerMillion: z.number().min(0),
  outputPerMillion: z.number().min(0),
  fallbacks: z.array(z.string().min(1)).default([]),
  description: z.string().default(""),
  acceptsTemperature: z.boolean().optional(),
  minOutputTokens: z.number().int().positive().max(64000).optional(),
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
