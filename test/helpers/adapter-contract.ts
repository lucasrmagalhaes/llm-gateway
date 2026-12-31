import { describe, expect, it } from "vitest";
import type { FetchImpl } from "../../src/providers/http.js";
import type {
  CatalogModel,
  ChatMessage,
  CompletionResult,
  FinishReason,
  GenerationOptions,
  Provider,
  ProviderCall,
  RequestedOptions,
  ResponseFormat,
  StreamEvent,
  ToolCall,
  ToolChoice,
  ToolDefinition,
} from "../../src/types.js";
import { jsonResponse } from "./app.js";

/** Chamada de ferramenta que o provedor simulado devolve. */
export interface FakeToolCall {
  id: string;
  name: string;
  /** Texto JSON. `null` simula uma chamada em que o provedor não manda argumento nenhum. */
  arguments: string | null;
}

export interface FakeReply {
  text?: string;
  toolCalls?: FakeToolCall[];
  /** "cut" só existe no stream: a conexão fecha sem o provedor dizer que terminou. */
  finish?: "natural" | "length" | "content_filter" | "cut";
}

/** O pedido que chegou ao provedor, lido do formato dele e devolvido num formato neutro. */
export interface SentRequest {
  tools?: Array<Pick<ToolDefinition, "name" | "description" | "parameters">>;
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  topP?: number;
  stop?: string[];
  seed?: number;
  responseFormat?: { type: ResponseFormat["type"]; schema?: unknown };
  messages: SentMessage[];
}

export interface SentMessage {
  /** "user" também para o resultado de ferramenta nos provedores em que ele vai numa mensagem do usuário. */
  role: "user" | "assistant" | "tool";
  text?: string;
  calls?: Array<{ id: string; name: string; arguments: unknown }>;
  results?: Array<{ id: string; text: string }>;
}

/**
 * O que cada adaptador fornece para rodar o contrato. As respostas são escritas no formato do
 * provedor, a partir da documentação dele. As leituras fazem o caminho inverso do adaptador.
 */
export interface AdapterFixture {
  name: string;
  /** Entrada do catálogo usada nos testes. */
  model: CatalogModel;
  create(fetchImpl: FetchImpl): Provider;
  /** Corpo JSON de uma resposta inteira. */
  reply(reply: FakeReply): unknown;
  /** A mesma resposta em quadros SSE, com os argumentos partidos em mais de um quadro se o provedor fizer isso. */
  stream(reply: FakeReply): string[];
  /** Quadro SSE de erro no meio do stream. */
  streamError(message: string): string;
  readRequest(body: Record<string, unknown>): SentRequest;
  /** Parâmetros que o provedor não aceita, no vocabulário da OpenAI. Precisa bater com docs/FERRAMENTAS.md. */
  rejects: string[];
  /** Parâmetros de amostragem que o modelo do teste atende sem usar. Quem os tira do pedido é o roteador. */
  ignores: string[];
}

export const WEATHER: ToolDefinition = {
  name: "buscar_clima",
  description: "Consulta o clima de uma cidade.",
  parameters: {
    type: "object",
    properties: { cidade: { type: "string" }, dias: { type: "integer" } },
    required: ["cidade"],
    additionalProperties: false,
  },
};
export const CLOCK: ToolDefinition = { name: "hora_atual", description: "Hora do servidor." };

const QUESTION: ChatMessage[] = [
  { role: "system", content: "seja breve" },
  { role: "user", content: "clima em São Paulo e hora" },
];

const TWO_CALLS: FakeToolCall[] = [
  { id: "call_a1", name: "buscar_clima", arguments: '{"cidade":"São Paulo","dias":2}' },
  { id: "call_b2", name: "hora_atual", arguments: "{}" },
];

function providerCall(model: CatalogModel, extra: Partial<ProviderCall> = {}): ProviderCall {
  return {
    model: model.upstreamModel,
    messages: QUESTION,
    maxTokens: 64,
    timeoutMs: 1000,
    upstreamParams: model.upstreamParams,
    ...extra,
  };
}

/** Resposta SSE entregue em pedaços de `size` bytes: linhas, eventos e acentos ficam divididos. */
export function choppedSse(frames: string[], size: number): Response {
  const bytes = new TextEncoder().encode(frames.join(""));
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

export interface Collected {
  content: string;
  toolCalls: ToolCall[];
  finishReason: FinishReason | undefined;
  events: StreamEvent[];
}

/** Junta os eventos como um cliente faria e confere a ordem deles. */
export async function collect(events: AsyncIterable<StreamEvent>): Promise<Collected> {
  const out: Collected = { content: "", toolCalls: [], finishReason: undefined, events: [] };
  for await (const event of events) {
    expect(out.finishReason, "nenhum evento vem depois do done").toBeUndefined();
    out.events.push(event);
    if (event.type === "delta") out.content += event.text;
    else if (event.type === "tool_start") {
      expect(event.index, "os índices são contínuos a partir de 0").toBe(out.toolCalls.length);
      const { id, name, state } = event;
      out.toolCalls.push({ id, name, arguments: "", ...(state ? { state } : {}) });
    } else if (event.type === "tool_arguments") {
      const call = out.toolCalls[event.index];
      if (!call) throw new Error(`Argumentos da chamada ${event.index} antes do começo dela.`);
      call.arguments += event.text;
    } else out.finishReason = event.finishReason;
  }
  return out;
}

function parsed(calls: ToolCall[] | undefined): Array<{ id: string; name: string; arguments: unknown }> {
  return (calls ?? []).map(({ id, name, arguments: args }) => ({ id, name, arguments: JSON.parse(args) }));
}

const SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

/** Cada parâmetro opcional: como pedir e o que o provedor tem que receber. */
const OPTIONS: Array<{
  param: string;
  title: string;
  options: GenerationOptions;
  sent: (request: SentRequest) => unknown;
  expected: unknown;
}> = [
  { param: "top_p", title: "top_p", options: { topP: 0.5 }, sent: (r) => r.topP, expected: 0.5 },
  { param: "stop", title: "stop", options: { stop: ["FIM", "###"] }, sent: (r) => r.stop, expected: ["FIM", "###"] },
  { param: "seed", title: "seed", options: { seed: 7 }, sent: (r) => r.seed, expected: 7 },
  {
    param: "response_format",
    title: "response_format json_object",
    options: { responseFormat: { type: "json_object" } },
    sent: (r) => r.responseFormat?.type,
    expected: "json_object",
  },
  {
    param: "response_format",
    title: "response_format json_schema",
    options: { responseFormat: { type: "json_schema", name: "saida", schema: SCHEMA } },
    sent: (r) => r.responseFormat,
    expected: { type: "json_schema", schema: SCHEMA },
  },
  {
    param: "parallel_tool_calls",
    title: "parallel_tool_calls false",
    options: { tools: [WEATHER], parallelToolCalls: false },
    sent: (r) => r.parallelToolCalls,
    expected: false,
  },
];

/**
 * Contrato que todo adaptador precisa passar. Nada sai para a rede: o fetch é sempre falso.
 * `rejects` usa o título do parâmetro em OPTIONS, para separar json_object de json_schema, ou o título
 * da forma de tool_choice.
 */
export function describeAdapterContract(fixture: AdapterFixture): void {
  const { model } = fixture;

  /** Roda o pedido sem streaming e devolve o que o provedor recebeu e o que o adaptador leu. */
  async function complete(
    extra: Partial<ProviderCall>,
    reply: FakeReply = { text: "ok" },
  ): Promise<{ sent: SentRequest; body: Record<string, unknown>; result: CompletionResult }> {
    let body: Record<string, unknown> = {};
    const provider = fixture.create(async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(fixture.reply(reply));
    });
    const result = await provider.complete(providerCall(model, extra));
    return { sent: fixture.readRequest(body), body, result };
  }

  function stream(frames: string[], size = 1_000_000): Promise<Collected> {
    const provider = fixture.create(async () => choppedSse(frames, size));
    return collect(provider.stream(providerCall(model, { tools: [WEATHER, CLOCK] })));
  }

  describe(`contrato do adaptador: ${fixture.name}`, () => {
    it("traduz a definicao das ferramentas, com e sem parametros", async () => {
      const { sent } = await complete({ tools: [WEATHER, CLOCK] });
      expect(sent.tools).toHaveLength(2);
      expect(sent.tools?.[0]).toEqual(WEATHER);
      expect(sent.tools?.[1]).toMatchObject({ name: CLOCK.name, description: CLOCK.description });
      expect(sent.tools?.[1]?.parameters?.properties ?? {}).toEqual({});
    });

    it("nao manda nada sobre ferramentas quando o pedido nao tem", async () => {
      const { sent, body } = await complete({});
      expect(sent.tools).toBeUndefined();
      expect(sent.toolChoice).toBeUndefined();
      expect(JSON.stringify(body)).not.toMatch(/tool|function/i);
    });

    it.each<[string, ToolChoice]>([
      ["auto", "auto"],
      ["none", "none"],
      ["required", "required"],
      ["funcao nomeada", { name: "hora_atual" }],
    ])("traduz ou recusa tool_choice: %s", async (title, toolChoice) => {
      if (fixture.rejects.includes(`tool_choice ${title}`)) {
        const provider = fixture.create(async () => jsonResponse({}));
        expect(provider.unsupported(model, { tools: [WEATHER, CLOCK], toolChoice, stream: false })).toBe("tool_choice");
        return;
      }
      const { sent } = await complete({ tools: [WEATHER, CLOCK], toolChoice });
      expect(sent.toolChoice).toEqual(toolChoice);
    });

    it.each(OPTIONS)(
      "repassa, recusa ou avisa que ignora, sem descartar calado: $title",
      async ({ param, title, options, sent, expected }) => {
        const provider = fixture.create(async () => jsonResponse({}));
        const requested: RequestedOptions = { ...options, stream: false };
        if (fixture.rejects.includes(title)) {
          expect(provider.unsupported(model, requested)).toBe(param);
          return;
        }
        expect(provider.unsupported(model, requested)).toBeNull();
        expect(provider.ignored(model, requested)).toEqual(fixture.ignores.includes(title) ? [param] : []);
        if (fixture.ignores.includes(title)) return;
        expect(sent((await complete(options)).sent)).toEqual(expected);
      },
    );

    it("aceita um pedido comum e um pedido com ferramentas", () => {
      const provider = fixture.create(async () => jsonResponse({}));
      for (const streaming of [false, true]) {
        expect(provider.unsupported(model, { stream: streaming })).toBeNull();
        expect(
          provider.unsupported(model, {
            stream: streaming,
            tools: [WEATHER],
            toolChoice: "auto",
            parallelToolCalls: true,
          }),
        ).toBeNull();
      }
    });

    it("traduz o historico com duas chamadas, os dois resultados e uma nova pergunta", async () => {
      const { sent } = await complete({
        tools: [WEATHER, CLOCK],
        messages: [
          ...QUESTION,
          { role: "assistant", content: "", toolCalls: TWO_CALLS.map((c) => ({ ...c, arguments: c.arguments ?? "" })) },
          { role: "tool", toolCallId: "call_a1", content: "22 graus" },
          { role: "tool", toolCallId: "call_b2", content: "" },
          { role: "user", content: "e amanhã?" },
        ],
      });
      const [user, assistant, ...rest] = sent.messages;
      expect(user).toMatchObject({ role: "user", text: "clima em São Paulo e hora" });
      expect(assistant?.role).toBe("assistant");
      // Texto vazio é inválido na Anthropic, então não pode virar um bloco.
      expect(assistant?.text).toBeUndefined();
      expect(assistant?.calls).toEqual([
        { id: "call_a1", name: "buscar_clima", arguments: { cidade: "São Paulo", dias: 2 } },
        { id: "call_b2", name: "hora_atual", arguments: {} },
      ]);
      expect(rest.flatMap((message) => message.results ?? [])).toEqual([
        { id: "call_a1", text: "22 graus" },
        { id: "call_b2", text: "" },
      ]);
      expect(rest.at(-1)?.text).toBe("e amanhã?");
    });

    it("mantem o texto que veio junto da chamada", async () => {
      const { sent } = await complete({
        tools: [CLOCK],
        messages: [
          ...QUESTION,
          {
            role: "assistant",
            content: "vou olhar",
            toolCalls: [{ id: "call_b2", name: "hora_atual", arguments: "{}" }],
          },
          { role: "tool", toolCallId: "call_b2", content: "10h" },
        ],
      });
      expect(sent.messages[1]).toMatchObject({ text: "vou olhar", calls: [{ id: "call_b2" }] });
    });

    it("nao quebra quando o historico traz argumentos que nao sao JSON", async () => {
      const { sent } = await complete({
        tools: [WEATHER],
        messages: [
          ...QUESTION,
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_a1", name: "buscar_clima", arguments: '{"cidade": Recife' }],
          },
          { role: "tool", toolCallId: "call_a1", content: "argumentos invalidos" },
        ],
      });
      // O texto original chega ao modelo, solto ou dentro de um objeto, para ele entender o erro.
      expect(JSON.stringify(sent.messages[1]?.calls?.[0]?.arguments)).toContain("Recife");
    });

    it("le texto e duas chamadas na mesma resposta", async () => {
      const { result } = await complete({ tools: [WEATHER, CLOCK] }, { text: "um momento", toolCalls: TWO_CALLS });
      expect(result.content).toBe("um momento");
      expect(parsed(result.toolCalls)).toEqual([
        { id: "call_a1", name: "buscar_clima", arguments: { cidade: "São Paulo", dias: 2 } },
        { id: "call_b2", name: "hora_atual", arguments: {} },
      ]);
      expect(result.finishReason).toBe("tool_calls");
    });

    it("sem chamada, nao inventa toolCalls", async () => {
      const { result } = await complete({ tools: [WEATHER] }, { text: "oi" });
      expect(result.toolCalls).toBeUndefined();
      expect(result.finishReason).toBe("stop");
    });

    it.each(["length", "content_filter"] as const)(
      "avisa quando a resposta com chamada parou por %s",
      async (finish) => {
        const reply: FakeReply = { toolCalls: TWO_CALLS.slice(0, 1), finish };
        expect((await complete({ tools: [WEATHER] }, reply)).result.finishReason).toBe(finish);
        expect((await stream(fixture.stream(reply))).finishReason).toBe(finish);
      },
    );

    it.each([1, 7, 64, 1_000_000])("em stream, da o mesmo resultado com pedacos de %i bytes", async (size) => {
      const collected = await stream(fixture.stream({ text: "um momento", toolCalls: TWO_CALLS }), size);
      expect(collected.content).toBe("um momento");
      expect(parsed(collected.toolCalls)).toEqual([
        { id: "call_a1", name: "buscar_clima", arguments: { cidade: "São Paulo", dias: 2 } },
        { id: "call_b2", name: "hora_atual", arguments: {} },
      ]);
      expect(collected.finishReason).toBe("tool_calls");
    });

    it("troca a falta de argumentos por um objeto vazio, com e sem stream", async () => {
      const reply: FakeReply = { toolCalls: [{ id: "call_b2", name: "hora_atual", arguments: null }] };
      expect((await complete({ tools: [CLOCK] }, reply)).result.toolCalls?.[0]?.arguments).toBe("{}");
      expect((await stream(fixture.stream(reply))).toolCalls[0]?.arguments).toBe("{}");
    });

    it("falha com ProviderError quando o stream traz um erro no meio da chamada", async () => {
      const frames = fixture.stream({ toolCalls: TWO_CALLS });
      const broken = [...frames.slice(0, 2), fixture.streamError("caiu no meio")];
      await expect(stream(broken)).rejects.toMatchObject({
        name: "ProviderError",
        message: `O provedor ${model.provider} interrompeu o stream.`,
        detail: "caiu no meio",
      });
    });

    it("falha quando o stream acaba com uma chamada e sem motivo de parada", async () => {
      const frames = fixture.stream({ toolCalls: TWO_CALLS, finish: "cut" });
      await expect(stream(frames)).rejects.toMatchObject({ name: "ProviderError", retryable: true });
    });

    it("cancela a chamada ao provedor quando o consumidor para no meio", async () => {
      let signal: AbortSignal | null | undefined;
      const frames = fixture.stream({ text: "um momento", toolCalls: TWO_CALLS });
      const provider = fixture.create(async (_url, init) => {
        signal = init?.signal;
        return choppedSse(frames, 1_000_000);
      });
      for await (const _event of provider.stream(providerCall(model, { tools: [WEATHER] }))) break;
      expect(signal?.aborted).toBe(true);
    });
  });
}
