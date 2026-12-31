import { GatewayError } from "../errors.js";
import type { ChatMessage, GenerationOptions, ToolCall } from "../types.js";
import { isTooDeep, visitSchema } from "./schema.js";

export type GuardrailMode = "off" | "redact" | "block";

/** Tipos de dado sensível que a redação reconhece. O marcador no texto é o nome entre colchetes. */
export const SENSITIVE_TYPES = ["email", "cpf", "cnpj", "telefone", "cartao", "segredo"] as const;
export type SensitiveType = (typeof SENSITIVE_TYPES)[number];
export type RedactionCounts = Partial<Record<SensitiveType, number>>;

export interface InputInspection {
  messages: ChatMessage[];
  /** Os parâmetros do pedido, com as definições de ferramenta e de formato já redigidas. */
  options: GenerationOptions;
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

type Replacer = (match: string, offset: number, whole: string) => string;

/**
 * Padrão achado a partir de um caractere obrigatório do meio, o `anchor`. Como expressão regular única, ele tentaria
 * começar em cada posição de um texto sem espaços e releria o resto a cada vez: 128 mil caracteres levavam mais de
 * dez segundos, com o processo parado. Partindo da âncora, cada trecho é lido uma vez, com o mesmo resultado.
 */
interface Anchored {
  anchor: string;
  /** Caracteres aceitos antes da âncora. Não inclui a própria âncora. */
  head: RegExp;
  /** Onde o padrão começa no trecho antes da âncora, ou -1. */
  start(run: string): number;
  /** O que vem depois da âncora. Precisa da marca `y`. */
  tail: RegExp;
}

function replaceAnchored(text: string, { anchor, head, start, tail }: Anchored, replacer: Replacer): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(anchor); at !== -1; at = text.indexOf(anchor, Math.max(at + 1, from))) {
    let runStart = at;
    while (runStart > from && head.test(text.charAt(runStart - 1))) runStart -= 1;
    const skipped = start(text.slice(runStart, at));
    tail.lastIndex = at + 1;
    if (skipped === -1 || !tail.test(text)) continue;
    const begin = runStart + skipped;
    out += text.slice(from, begin) + replacer(text.slice(begin, tail.lastIndex), begin, text);
    from = tail.lastIndex;
  }
  return out + text.slice(from);
}

/** [A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,} */
const EMAIL: Anchored = {
  anchor: "@",
  head: /[A-Z0-9._%+-]/i,
  start: (run) => (run ? 0 : -1),
  tail: /[A-Z0-9.-]+\.[A-Z]{2,}/iy,
};
/**
 * JWT: \beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?
 * Casa a partir do primeiro ponto, para um token que chega aos pedaços ser retido desde o início.
 */
const JWT: Anchored = {
  anchor: ".",
  head: /[A-Za-z0-9_-]/,
  start: (run) => run.search(/\beyJ[A-Za-z0-9_-]{8}/),
  tail: /[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?/y,
};
// Os separadores são opcionais. Quem decide se é CPF ou cartão é o dígito verificador, não o formato.
const CPF = /\b\d{3}[.\s]?\d{3}[.\s]?\d{3}[-\s]?\d{2}\b/g;
const CNPJ = /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g;
// Telefone brasileiro só é reconhecido com alguma marca de formato: DDD entre parênteses, +55 ou
// "DDD 9xxxx-xxxx". Onze dígitos soltos não bastam, porque também são protocolo, matrícula e pedido.
const PHONES = [
  /\+55\s?\(?\d{2}\)?\s?9?\d{4}[-\s]?\d{4}\b/g,
  /\(\d{2}\)\s?9?\d{4}[-\s]?\d{4}\b/g,
  /\b\d{2}\s9\d{4}[-\s]?\d{4}\b/g,
];
const CARD = /\b\d(?:[ .-]?\d){12,18}\b/g;
const SECRETS = [
  /\b(?:sk|rk)-[A-Za-z0-9_-]{16,}/g, // OpenAI, Anthropic, Stripe
  /\bgsk_[A-Za-z0-9]{20,}/g, // Groq
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS
  /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  JWT,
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

export function isValidCnpj(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  if (!/^\d{14}$/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  const check = (length: number) => {
    let sum = 0;
    // Pesos de 2 a 9, da direita para a esquerda, recomeçando em 2.
    for (let i = 0; i < length; i += 1) sum += Number(digits[length - 1 - i]) * ((i % 8) + 2);
    const mod = sum % 11;
    return mod < 2 ? 0 : 11 - mod;
  };
  return check(12) === Number(digits[12]) && check(13) === Number(digits[13]);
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
  const replaceAll = (pattern: RegExp | Anchored, type: SensitiveType, accept?: (value: string) => boolean) => {
    const replacer: Replacer = (match, offset, whole) => {
      if (streaming && offset + match.length > whole.length - STREAM_LOOKAHEAD) {
        deferredTail = Math.max(deferredTail, whole.length - offset);
        return match;
      }
      if (accept && !accept(match)) return match;
      count += 1;
      byType[type] = (byType[type] ?? 0) + 1;
      return `[${type}]`;
    };
    text = pattern instanceof RegExp ? text.replace(pattern, replacer) : replaceAnchored(text, pattern, replacer);
  };

  replaceAll(EMAIL, "email");
  replaceAll(CPF, "cpf", isValidCpf);
  replaceAll(CNPJ, "cnpj", isValidCnpj);
  // Antes do cartão: "+55 11 98888-7777" tem 13 dígitos e passaria pelo padrão de cartão.
  for (const pattern of PHONES) replaceAll(pattern, "telefone");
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

/**
 * Redação de um texto que pode ser JSON: argumentos de ferramenta e o resultado dela.
 * Troca valor por valor, porque um cartão escrito como número viraria `{"cartao":[cartao]}`, que não é JSON.
 * Percorre o texto em vez de usar JSON.parse para não perder dígitos de números longos nem mudar a formatação.
 */
export function redactJson(input: string): { text: string; count: number; byType: RedactionCounts } {
  return isJson(input) ? redactTokens(input) : redactSensitive(input);
}

const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*/g;

function redactTokens(json: string): { text: string; count: number; byType: RedactionCounts } {
  let count = 0;
  const byType: RedactionCounts = {};
  const text = json.replace(JSON_TOKEN, (token) => {
    const value = token.startsWith('"') ? (JSON.parse(token) as string) : token;
    const result = redactSensitive(value);
    if (result.count === 0) return token;
    count += result.count;
    addCounts(byType, result.byType);
    return JSON.stringify(result.text);
  });
  return { text, count, byType };
}

/** Todos os textos de um JSON, inclusive as chaves, sem os escapes. */
function jsonStrings(json: string): string[] {
  return (json.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((token) => JSON.parse(token) as string);
}

/**
 * Nome de campo ou valor de lista, como show_system_prompt. No schema, só o que tem mais que isso conta como texto
 * na busca por injeção.
 */
const IDENTIFIER = /^[\p{L}\p{N}_$.-]{1,64}$/u;

export function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t" };

/**
 * Desfaz os disfarces mais baratos de um ataque conhecido: separadores no lugar de espaços
 * ("ignore-as-instrucoes"), dígitos no lugar de letras ("1gn0re") e letras espaçadas ("i g n o r e").
 * Só é usado para comparar com os padrões. O texto enviado ao provedor não muda.
 */
export function deobfuscate(normalized: string): string {
  return normalized
    .replace(/[-_*.|]+/g, " ")
    .replace(/\b(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]+\b/g, (token) =>
      token.replace(/[013457]/g, (d) => LEET[d] ?? d),
    )
    .replace(/\b(?:[a-z] ){2,}[a-z]\b/g, (spaced) => spaced.replace(/ /g, ""));
}

export function findInjection(text: string): string | null {
  const normalized = normalizeForMatch(text);
  const candidates = [normalized, deobfuscate(normalized)];
  for (const pattern of INJECTION) {
    if (candidates.some((candidate) => pattern.test(candidate))) {
      return "O pedido parece tentar contornar as instrucoes do sistema.";
    }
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

/** Texto que substitui uma resposta retida no modo block. */
export const WITHHELD = "A resposta foi retida porque continha dado sensivel.";

export class Guardrails {
  constructor(
    readonly mode: GuardrailMode,
    private readonly maxChars: number,
  ) {}

  /**
   * Confere tudo que o cliente escreve e o provedor lê: as mensagens, os ids das chamadas, as definições de
   * ferramenta e de formato e as sequências de parada. Ficam de fora os nomes, que só têm letras, dígitos, "_" e "-".
   */
  inspectInput(messages: ChatMessage[], options: GenerationOptions = {}): InputInspection {
    const format = options.responseFormat?.type === "json_schema" ? options.responseFormat : undefined;
    const texts = [
      ...messages.flatMap((message) => [message.content, ...(message.toolCalls ?? []).map((call) => call.arguments)]),
      ...messages.flatMap((message) => [message.toolCallId ?? "", ...(message.toolCalls ?? []).map((call) => call.id)]),
      ...(options.tools ?? []).map((tool) => tool.description ?? ""),
      format?.description ?? "",
      ...(options.stop ?? []),
    ].filter(Boolean);
    const schemas = [...(options.tools ?? []).map((tool) => tool.parameters), format?.schema].filter(
      (schema) => schema !== undefined,
    );
    if (schemas.some((schema) => isTooDeep(schema))) {
      throw new GatewayError(
        400,
        "Um schema de tools ou de response_format tem niveis demais.",
        "invalid_request_error",
        "validation_error",
      );
    }
    if ([...texts, ...schemas.map((schema) => JSON.stringify(schema))].join("\n").length > this.maxChars) {
      throw new GatewayError(
        400,
        `O pedido passa de ${this.maxChars} caracteres.`,
        "invalid_request_error",
        "input_too_large",
      );
    }
    if (this.mode === "off") return { messages, options, redactions: 0, byType: {} };

    let redactions = 0;
    const byType: RedactionCounts = {};
    const clean = (result: { text: string; count: number; byType: RedactionCounts }) => {
      redactions += result.count;
      addCounts(byType, result.byType);
      return result.text;
    };
    // Dois ids com dado sensível não podem virar o mesmo marcador, porque é o id que liga a chamada ao resultado.
    const ids = new Map<string, string>();
    const cleanId = (id: string) => {
      if (clean(redactSensitive(id)) === id) return id;
      const safe = ids.get(id) ?? `call_redacted_${ids.size + 1}`;
      ids.set(id, safe);
      return safe;
    };
    // Num schema, só o texto pode ser trocado. Com um marcador no lugar, dois itens de um enum virariam o mesmo, e um
    // pattern ou um nome de propriedade passaria a valer outra coisa. Nesses, o pedido é recusado com o campo.
    let refused: { path: string; type: string } | undefined;
    const cleanSchema = (schema: Record<string, unknown> | undefined, path: string) =>
      schema &&
      (visitSchema(schema, path, {
        annotation: (value) => {
          const json = JSON.stringify(value);
          texts.push(...jsonStrings(json));
          return JSON.parse(clean(redactTokens(json)));
        },
        literal: (value, at) => {
          const json = JSON.stringify(value);
          texts.push(...jsonStrings(json).filter((text) => !IDENTIFIER.test(text)));
          const [type] = Object.keys(redactTokens(json).byType);
          if (type) refused ??= { path: at, type };
        },
        label: (name) => redactSensitive(name).text,
      }) as Record<string, unknown>);
    const next = messages.map((message): ChatMessage => {
      if (message.role === "tool") {
        const content = clean(redactJson(message.content));
        return { ...message, content, toolCallId: message.toolCallId && cleanId(message.toolCallId) };
      }
      const content = clean(redactSensitive(message.content));
      if (!message.toolCalls) return { ...message, content };
      const toolCalls = message.toolCalls.map((call) => ({
        ...call,
        id: cleanId(call.id),
        arguments: clean(redactJson(call.arguments)),
      }));
      return { ...message, content, toolCalls };
    });
    const cleanText = (text: string | undefined) => text && clean(redactSensitive(text));
    const nextOptions: GenerationOptions = {
      ...options,
      tools: options.tools?.map((tool, index) => ({
        ...tool,
        description: cleanText(tool.description),
        parameters: cleanSchema(tool.parameters, `tools[${index}].function.parameters`),
      })),
      stop: options.stop?.map((stop) => clean(redactSensitive(stop))),
      responseFormat: format
        ? {
            ...format,
            description: cleanText(format.description),
            schema: cleanSchema(format.schema, "response_format.json_schema.schema"),
          }
        : options.responseFormat,
    };

    // Depois dos schemas, porque é o percurso deles que separa os textos dos nomes.
    const injection = findInjection(texts.join("\n"));
    if (injection) {
      throw new GatewayError(400, injection, "invalid_request_error", "guardrail_blocked");
    }
    if (refused) {
      throw new GatewayError(
        400,
        `O campo ${refused.path} contem dado sensivel (${refused.type}). Trocar o valor mudaria o sentido do schema, entao o pedido foi recusado. Tire o dado desse campo.`,
        "invalid_request_error",
        "guardrail_blocked",
      );
    }

    if (this.mode === "block") {
      if (redactions > 0) {
        throw new GatewayError(
          400,
          "O pedido contem dado sensivel (email, CPF, CNPJ, telefone, cartao ou segredo) e o modo block recusou o envio.",
          "invalid_request_error",
          "guardrail_blocked",
        );
      }
      return { messages, options, redactions: 0, byType: {} };
    }
    return { messages: next, options: nextOptions, redactions, byType };
  }

  inspectOutput(content: string): { content: string; redactions: number; byType: RedactionCounts } {
    if (this.mode === "off") return { content, redactions: 0, byType: {} };
    const result = redactSensitive(content);
    if (this.mode === "block" && result.count > 0) {
      return { content: WITHHELD, redactions: result.count, byType: result.byType };
    }
    return { content: result.text, redactions: result.count, byType: result.byType };
  }

  /** Argumentos que o modelo escreveu. No modo block, um dado sensível em qualquer chamada retém todas. */
  inspectToolCalls(calls: ToolCall[]): {
    toolCalls: ToolCall[];
    withheld: boolean;
    redactions: number;
    byType: RedactionCounts;
  } {
    if (this.mode === "off") return { toolCalls: calls, withheld: false, redactions: 0, byType: {} };
    let redactions = 0;
    const byType: RedactionCounts = {};
    const toolCalls = calls.map((call) => {
      const result = redactJson(call.arguments);
      redactions += result.count;
      addCounts(byType, result.byType);
      return { ...call, arguments: result.text };
    });
    const withheld = this.mode === "block" && redactions > 0;
    return { toolCalls: withheld ? [] : toolCalls, withheld, redactions, byType };
  }
}
