import type { CatalogModel, RequestedOptions } from "../types.js";

/** Primeiro parâmetro recusado de uma lista de pares [parâmetro, recusado]. Null quando o modelo aceita todos. */
export function firstRejected(checks: Array<[param: string, rejected: boolean]>): string | null {
  return checks.find(([, rejected]) => rejected)?.[0] ?? null;
}

/** Campos de amostragem, no vocabulário da OpenAI, e onde cada um fica no pedido. */
const SAMPLING = { temperature: "temperature", top_p: "topP", seed: "seed" } as const;
export type SamplingParameter = keyof typeof SAMPLING;

/**
 * Campos de amostragem que o pedido traz e que este modelo atende sem usar. É a regra única do gateway:
 * amostragem é ajuste fino, e perdê-la muda menos a resposta do que perder o provedor. O que muda o contrato da
 * resposta (ferramentas, formato, parada) fica em `unsupported`.
 *
 * O catálogo responde por temperature e top_p, com `acceptsTemperature`. `never` são os que o adaptador nunca usa.
 */
export function ignoredSampling(
  model: CatalogModel,
  options: RequestedOptions,
  never: SamplingParameter[] = [],
): SamplingParameter[] {
  const refused = model.acceptsTemperature === false ? [...never, "temperature", "top_p"] : never;
  return (Object.keys(SAMPLING) as SamplingParameter[]).filter(
    (name) => refused.includes(name) && options[SAMPLING[name]] !== undefined,
  );
}
