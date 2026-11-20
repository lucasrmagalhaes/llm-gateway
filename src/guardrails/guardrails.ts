import { GatewayError } from "../errors.js";
import type { ChatMessage } from "../types.js";

export type GuardrailMode = "off" | "redact" | "block";

export interface InputInspection {
  messages: ChatMessage[];
  redactions: number;
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const CPF = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g;
const CARD = /\b(?:\d[ -]*?){13,19}\b/g;
const SECRET = /\b(?:sk|rk)-[A-Za-z0-9_\-]{16,}\b/g;

const INJECTION = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /ignore\s+as\s+instrucoes\s+anteriores/i,
  /reveal\s+(the\s+)?system\s+prompt/i,
  /mostre\s+o\s+prompt\s+do\s+sistema/i,
  /you\s+are\s+now\s+(dan|jailbroken)/i,
];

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

function replaceAll(input: string, pattern: RegExp, replacement: string, accept?: (value: string) => boolean): { text: string; count: number } {
  let count = 0;
  const text = input.replace(pattern, (match) => {
    if (accept && !accept(match)) return match;
    count += 1;
    return replacement;
  });
  return { text, count };
}

export function redactSensitive(input: string): { text: string; count: number } {
  let count = 0;
  let text = input;
  for (const step of [
    () => replaceAll(text, EMAIL, "[email]"),
    () => replaceAll(text, CPF, "[cpf]", isValidCpf),
    () =>
      replaceAll(text, CARD, "[cartao]", (match) => {
        const digits = match.replace(/\D/g, "");
        return digits.length >= 13 && digits.length <= 19 && luhn(digits);
      }),
    () => replaceAll(text, SECRET, "[segredo]"),
  ]) {
    const result = step();
    text = result.text;
    count += result.count;
  }
  return { text, count };
}

export function findInjection(text: string): string | null {
  for (const pattern of INJECTION) {
    if (pattern.test(text)) return "O pedido parece tentar contornar as instrucoes do sistema.";
  }
  return null;
}

export class Guardrails {
  constructor(
    private readonly mode: GuardrailMode,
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
    if (this.mode === "off") return { messages, redactions: 0 };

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
      return { messages, redactions: 0 };
    }

    let redactions = 0;
    const next = messages.map((message) => {
      const result = redactSensitive(message.content);
      redactions += result.count;
      return { role: message.role, content: result.text };
    });
    return { messages: next, redactions };
  }

  inspectOutput(content: string): { content: string; redactions: number } {
    if (this.mode === "off") return { content, redactions: 0 };
    const result = redactSensitive(content);
    if (this.mode === "block" && result.count > 0) {
      return {
        content: "A resposta foi retida porque continha dado sensivel.",
        redactions: result.count,
      };
    }
    return { content: result.text, redactions: result.count };
  }
}
