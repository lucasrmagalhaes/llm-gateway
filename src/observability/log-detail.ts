import type { AppConfig } from "../config.js";
import { redactSensitive } from "../guardrails/guardrails.js";

/** Bastante para o motivo de uma recusa, e pouco para uma resposta de erro enorme não encher o log. */
const MAX_DETAIL = 500;
/** Uma chave mais curta apareceria dentro de palavras comuns, e trocá-la deixaria o log ilegível. */
const MIN_SECRET = 8;

/** As chaves que o processo conhece, da maior para a menor, porque uma pode ser o começo de outra. */
function knownSecrets(config: AppConfig): string[] {
  return [
    config.openaiApiKey,
    config.anthropicApiKey,
    config.geminiApiKey,
    config.groqApiKey,
    config.deepseekApiKey,
    config.langfuseSecretKey,
    ...config.keys.map((key) => key.secret),
  ]
    .filter((secret) => secret.length >= MIN_SECRET)
    .sort((a, b) => b.length - a.length);
}

/**
 * Prepara para o log o texto que veio do provedor. Ele pode repetir o pedido ou uma chave, então sai redigido mesmo
 * com GUARDRAIL_MODE=off. As chaves configuradas são trocadas antes, porque nem todas têm um formato reconhecível.
 * O corte vem por último: antes da redação, partiria um dado, e o pedaço não seria reconhecido.
 */
export function detailForLog(config: AppConfig): (detail: string | undefined) => string | undefined {
  const secrets = knownSecrets(config);
  return (detail) => {
    if (!detail) return undefined;
    const clean = secrets.reduce((text, secret) => text.replaceAll(secret, "[segredo]"), detail);
    return redactSensitive(clean).text.slice(0, MAX_DETAIL);
  };
}
