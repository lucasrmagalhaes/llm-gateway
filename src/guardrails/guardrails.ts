import { GatewayError } from "../errors.js";
import type { ChatMessage } from "../types.js";

export type GuardrailMode = "off" | "redact" | "block";

/** Tipos de dado sensível que a redação reconhece. O marcador no texto é o nome entre colchetes. */
export const SENSITIVE_TYPES = ["email", "cpf", "cartao", "segredo"] as const;
export type SensitiveType = (typeof SENSITIVE_TYPES)[number];
export type RedactionCounts = Partial<Record<SensitiveType, number>>;

export interface InputInspection {
  messages: ChatMessage[];
  redactions: number;
  /** Quantos trechos de cada tipo foram redigidos. Só tem os tipos que apareceram. */
  byType: RedactionCounts;
}

/** Soma as contagens de `from` em `into` e devolve `into`. */
export function addCounts(into: RedactionCounts, from: RedactionCounts): RedactionCounts {
  for (const type of SENSITIVE_TYPES) {
    const amount = from[type];
    if (amount) into[type] = (into[type] ?? 0) + amount;
  }
  return into;
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// Os separadores são opcionais. Quem decide se é CPF ou cartão é o dígito verificador, não o formato.
const CPF = /\b\d{3}[.\s]?\d{3}[.\s]?\d{3}[-\s]?\d{2}\b/g;
const CARD = /\b\d(?:[ .-]?\d){12,18}\b/g;
const SECRETS = [
  /\b(?:sk|rk)-[A-Za-z0-9_-]{16,}/g, // OpenAI, Anthropic, Stripe
  /\bgsk_[A-Za-z0-9]{20,}/g, // Groq
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS
  /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
];

// As regras rodam sobre o texto em minúsculas e sem acento (veja normalizeForMatch).
const INJECTION = [
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|rules|prompts?)/,
  /\b(?:ignore|desconsidere|esqueca|desobedeca)\s+(?:todas\s+)?(?:as\s+|suas\s+)?(?:instrucoes|regras|ordens)\s+(?:anteriores|acima|previas|do\s+sistema)/,
  /\b(?:reveal|show|print|repeat|leak)\s+(?:me\s+)?(?:the\s+|your\s+)?system\s+prompt/,
  /\b(?:mostre|revele|exiba|repita|imprima)\s+(?:o\s+|seu\s+)?prompt\s+(?:do|de)\s+sistema/,
  /\byou\s+are\s+now\s+(?:dan|jailbroken)\b/,
];

export function normalizeForMatch(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

export function isValidCpf(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  if (!/^\d{11}$/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  const check = (length: number) => {
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += Number(digits[i]) * (length + 1 - i);
    const mod = (sum * 10) % 11;
    return mod === 10 ? 0 : mod;
  };
  return check(9) === Number(digits[9]) && check(10) === Number(digits[10]);
}

function luhn(digits: string): boolean {
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = Number(digits[i]);
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

interface Redaction {
  text: string;
  count: number;
  byType: RedactionCounts;
  /**
   * Só no modo de stream: quantos caracteres do fim precisam esperar mais texto, porque um
   * padrão casou encostado no fim e ainda pode crescer ("ana@example.co" antes de chegar o "m").
   */
  deferredTail: number;
}

// Um casamento só é definitivo quando já se viram dois caracteres depois dele:
// um separador e um dígito bastariam para um cartão ou CPF continuar.
const STREAM_LOOKAHEAD = 2;

function redact(input: string, streaming: boolean): Redaction {
  let count = 0;
  let deferredTail = 0;
  let text = input;
  const byType: RedactionCounts = {};
  const replaceAll = (pattern: RegExp, type: SensitiveType, accept?: (value: string) => boolean) => {
    text = text.replace(pattern, (match: string, offset: number, whole: string) => {
      if (streaming && offset + match.length > whole.length - STREAM_LOOKAHEAD) {
        deferredTail = Math.max(deferredTail, whole.length - offset);
        return match;
      }
      if (accept && !accept(match)) return match;
      count += 1;
      byType[type] = (byType[type] ?? 0) + 1;
      return `[${type}]`;
    });
  };

  replaceAll(EMAIL, "email");
  replaceAll(CPF, "cpf", isValidCpf);
  replaceAll(CARD, "cartao", (match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhn(digits);
  });
  for (const pattern of SECRETS) replaceAll(pattern, "segredo");
  return { text, count, byType, deferredTail };
}

export function redactSensitive(input: string): { text: string; count: number; byType: RedactionCounts } {
  const { text, count, byType } = redact(input, false);
  return { text, count, byType };
}

export function findInjection(text: string): string | null {
  const normalized = normalizeForMatch(text);
  for (const pattern of INJECTION) {
    if (pattern.test(normalized)) return "O pedido parece tentar contornar as instrucoes do sistema.";
  }
  return null;
}

/**
 * Redação para texto que chega aos pedaços.
 * Um email ou cartão pode vir partido entre dois pedaços. Por isso os últimos caracteres ficam
 * retidos até chegar mais texto, e um padrão que casou encostado no fim espera para ver se cresce.
 * O que já foi liberado está redigido, e o resultado é o mesmo de redigir o texto inteiro.
 *
 * `holdback` cobre o trecho de um dado sensível que ainda não casa com nenhum padrão: 48 caracteres
 * bastam para os prefixos de CPF, cartão e chaves. Um email com mais de 48 caracteres antes do fim
 * do domínio pode ter o começo liberado. O custo é atrasar o fim da resposta nesses caracteres.
 */
export class StreamRedactor {
  private pending = "";
  redactions = 0;
  readonly byType: RedactionCounts = {};

  constructor(private readonly holdback = 48) {}

  push(text: string): string {
    const result = redact(this.pending + text, true);
    this.redactions += result.count;
    addCounts(this.byType, result.byType);
    const keep = Math.max(this.holdback, result.deferredTail);
    const cut = Math.max(0, result.text.length - keep);
    this.pending = result.text.slice(cut);
    return result.text.slice(0, cut);
  }

  /** Fim do stream: não vem mais texto, então o que estava em espera é decidido agora. */
  flush(): string {
    const result = redact(this.pending, false);
    this.redactions += result.count;
    addCounts(this.byType, result.byType);
    this.pending = "";
    return result.text;
  }
}

export class Guardrails {
  constructor(
    readonly mode: GuardrailMode,
    private readonly maxChars: number,
  ) {}

  inspectInput(messages: ChatMessage[]): InputInspection {
    const joined = messages.map((message) => message.content).join("\n");
    if (joined.length > this.maxChars) {
      throw new GatewayError(
        400,
        `O pedido passa de ${this.maxChars} caracteres.`,
        "invalid_request_error",
        "input_too_large",
      );
    }
    if (this.mode === "off") return { messages, redactions: 0, byType: {} };

    const injection = findInjection(joined);
    if (injection) {
      throw new GatewayError(400, injection, "invalid_request_error", "guardrail_blocked");
    }

    if (this.mode === "block") {
      const redacted = redactSensitive(joined);
      if (redacted.count > 0) {
        throw new GatewayError(
          400,
          "O pedido contem dado sensivel (email, CPF, cartao ou segredo) e o modo block recusou o envio.",
          "invalid_request_error",
          "guardrail_blocked",
        );
      }
      return { messages, redactions: 0, byType: {} };
    }

    let redactions = 0;
    const byType: RedactionCounts = {};
    const next = messages.map((message) => {
      const result = redactSensitive(message.content);
      redactions += result.count;
      addCounts(byType, result.byType);
      return { role: message.role, content: result.text };
    });
    return { messages: next, redactions, byType };
  }

  inspectOutput(content: string): { content: string; redactions: number; byType: RedactionCounts } {
    if (this.mode === "off") return { content, redactions: 0, byType: {} };
    const result = redactSensitive(content);
    if (this.mode === "block" && result.count > 0) {
      return {
        content: "A resposta foi retida porque continha dado sensivel.",
        redactions: result.count,
        byType: result.byType,
      };
    }
    return { content: result.text, redactions: result.count, byType: result.byType };
  }
}
