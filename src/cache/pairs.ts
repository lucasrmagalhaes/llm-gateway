/** Pares de paraphrases por reordenacao. O benchmark e os testes usam a mesma lista. */
export const PARAPHRASE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["explique em uma frase o que e um circuit breaker", "em uma frase explique o que e um circuit breaker"],
  ["como o cache semantico reduz custo de llm", "como reduz custo de llm o cache semantico"],
  ["liste vantagens de um gateway de modelos", "liste de um gateway de modelos as vantagens"],
  ["qual a diferenca entre cache exato e cache semantico", "qual a diferenca entre cache semantico e cache exato"],
  ["por que observar latencia e custo de cada provedor", "por que observar custo e latencia de cada provedor"],
  ["quando o disjuntor abre apos falhas consecutivas", "quando apos falhas consecutivas o disjuntor abre"],
  ["a cota diaria impede gasto acima do orcamento", "impede gasto acima do orcamento a cota diaria"],
  [
    "guardrails redactam email cpf e cartao antes do provedor",
    "guardrails redactam cpf email e cartao antes do provedor",
  ],
];

export const UNRELATED_PROMPTS: readonly string[] = [
  "qual e a capital do brasil",
  "receita de pao de queijo mineiro",
  "qual o placar do jogo de ontem",
];
