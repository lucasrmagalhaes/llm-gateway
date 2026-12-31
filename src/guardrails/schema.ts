/** Palavras do JSON Schema que só explicam. Mudar o texto delas não muda o que o schema aceita. */
const ANNOTATIONS = new Set(["title", "description", "$comment", "examples", "example"]);
/** Palavras cujo valor é um dado ou uma lista de nomes, e não outro schema. */
const DATA = new Set(["enum", "const", "default", "pattern", "required", "dependentRequired"]);
/** Palavras cujas chaves são nomes escolhidos pelo cliente, cada um com um schema. */
const NAMED = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** Limites numéricos. Um inteiro grande aqui é um limite, não um cartão ou um CPF. */
const LIMITS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);

/** Bem acima do que os provedores aceitam. Existe para um schema malicioso não estourar a pilha. */
const MAX_DEPTH = 100;

export function isTooDeep(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || value === null) return false;
  return depth >= MAX_DEPTH || Object.values(value).some((child) => isTooDeep(child, depth + 1));
}

export interface SchemaVisitor {
  /** Texto de leitura. O que for devolvido fica no lugar dele. */
  annotation(value: unknown): unknown;
  /** Valor ou nome que faz parte da regra. Não pode ser trocado sem mudar o sentido do schema. */
  literal(value: unknown, path: string): void;
  /** Como um nome aparece no caminho, que vai para a mensagem de erro. */
  label(name: string): string;
}

/** Percorre um JSON Schema separando o que é texto do que é regra, e devolve a cópia com os textos trocados. */
export function visitSchema(schema: unknown, path: string, visitor: SchemaVisitor): unknown {
  if (Array.isArray(schema)) return schema.map((item, index) => visitSchema(item, `${path}[${index}]`, visitor));
  if (typeof schema !== "object" || schema === null) {
    visitor.literal(schema, path);
    return schema;
  }
  return mapEntries(schema, path, visitor, (key, value, at) => {
    if (ANNOTATIONS.has(key)) return visitor.annotation(value);
    if (LIMITS.has(key) && typeof value === "number") return value;
    if (DATA.has(key)) {
      visitor.literal(value, at);
      return value;
    }
    if (NAMED.has(key) && typeof value === "object" && value !== null && !Array.isArray(value)) {
      return mapEntries(value, at, visitor, (_name, child, childAt) => visitSchema(child, childAt, visitor));
    }
    return visitSchema(value, at, visitor);
  });
}

function mapEntries(
  object: object,
  path: string,
  visitor: SchemaVisitor,
  map: (key: string, value: unknown, path: string) => unknown,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(object).map(([key, value]) => {
      const at = `${path}.${visitor.label(key)}`;
      visitor.literal(key, at);
      return [key, map(key, value, at)];
    }),
  );
}
