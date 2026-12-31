import { describe, expect, it } from "vitest";
import type { ProviderError } from "../src/errors.js";
import { BreakerRegistry } from "../src/routing/circuit-breaker.js";
import {
  type AttemptObserver,
  completeWithFallback,
  type RouteOptions,
  streamWithFallback,
} from "../src/routing/router.js";
import type { CatalogModel, Provider, StreamEvent } from "../src/types.js";

function model(id: string, provider: string): CatalogModel {
  return {
    id,
    provider,
    upstreamModel: id,
    inputPerMillion: 1,
    outputPerMillion: 1,
    fallbacks: [],
    description: id,
  };
}

const EVENTS: StreamEvent[] = [
  { type: "delta", text: "ola" },
  { type: "done", finishReason: "stop", promptTokens: 1, completionTokens: 1, upstreamModel: "x" },
];

/** Provedor que sempre responde. `brokenReturn` faz o fechamento do stream falhar. */
function provider(name: string, options: { brokenReturn?: boolean } = {}): Provider & { calls: number } {
  const fake = {
    name,
    calls: 0,
    isConfigured: () => true,
    unsupported: () => null,
    ignored: () => [],
    async complete() {
      fake.calls += 1;
      return {
        content: `de ${name}`,
        finishReason: "stop" as const,
        promptTokens: 1,
        completionTokens: 1,
        provider: name,
        upstreamModel: name,
      };
    },
    stream(): AsyncIterable<StreamEvent> {
      fake.calls += 1;
      const queue = [...EVENTS];
      return {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<StreamEvent>> => {
            const value = queue.shift();
            return value ? { value, done: false } : { value: undefined, done: true };
          },
          return: async (): Promise<IteratorResult<StreamEvent>> => {
            if (options.brokenReturn) throw new Error("fechamento quebrado");
            return { value: undefined, done: true };
          },
        }),
      };
    },
  };
  return fake;
}

/**
 * Cadeia com dois provedores e disjuntor que abre na primeira falha: um erro da telemetria contado
 * como falha do provedor abriria o circuito e mandaria o pedido para a reserva.
 */
function route(observer: AttemptObserver, providers = [provider("a"), provider("b")]) {
  const errors: unknown[] = [];
  const breakers = new BreakerRegistry(1, 60_000, Date.now);
  const options: RouteOptions = {
    requested: model("principal", "a"),
    chain: [model("principal", "a"), model("reserva", "b")],
    messages: [{ role: "user", content: "oi" }],
    temperature: 0,
    maxTokens: 16,
    options: {},
    requestedOptions: { stream: false },
    providers: new Map(providers.map((item) => [item.name, item])),
    breakers,
    timeoutMs: 1000,
    observer,
    onObserverError: (error) => errors.push(error),
  };
  return { options, errors, breakers, providers };
}

const fail = () => {
  throw new Error("telemetria quebrada");
};

async function drain(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const seen: StreamEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

describe("excecao inesperada num adaptador", () => {
  const quiet: AttemptObserver = {
    skipped: () => undefined,
    start: () => ({ completed: () => undefined, streamed: () => undefined, end: () => undefined }),
  };

  it("vai ao cliente com a mensagem do gateway, e o texto dela so para o log", async () => {
    const broken: Provider = {
      ...provider("a"),
      complete: async () => Promise.reject(new TypeError("trecho do pedido")),
      async *stream() {
        yield EVENTS[0] as StreamEvent;
        throw new TypeError("trecho do pedido");
      },
    };
    const { options } = route(quiet);
    const failures: Array<string | undefined> = [];
    const only = {
      ...options,
      chain: options.chain.slice(0, 1),
      providers: new Map([["a", broken]]),
      onProviderError: (error: ProviderError) => failures.push(error.detail),
    };
    const message = "Falha inesperada no provedor a.";
    await expect(completeWithFallback(only)).rejects.toThrow(`Ultimo erro: ${message}`);
    only.breakers = new BreakerRegistry(5, 60_000, Date.now);
    const routed = await streamWithFallback({ ...only, signal: new AbortController().signal });
    await expect(drain(routed.events)).rejects.toMatchObject({ name: "ProviderError", message });
    expect(failures).toEqual(["trecho do pedido", "trecho do pedido"]);
  });
});

describe("observador das tentativas", () => {
  it("um erro dele nao vira falha do provedor nem fallback", async () => {
    const broken: AttemptObserver = {
      skipped: fail,
      start: () => ({ completed: fail, streamed: fail, end: fail }),
    };
    const { options, errors, breakers, providers } = route(broken);
    const routed = await completeWithFallback(options);
    expect(routed.model.id).toBe("principal");
    expect(routed.fellback).toBe(false);
    expect(routed.attempts.map((attempt) => attempt.outcome)).toEqual(["ok"]);
    expect(providers[1]?.calls).toBe(0);
    expect(breakers.snapshot()).toEqual({ a: "closed" });
    // completed e end lançaram: os dois erros chegam a quem cuida deles.
    expect(errors).toHaveLength(2);
  });

  it("um erro ao comecar a tentativa tambem nao muda o roteamento", async () => {
    const { options, errors, breakers } = route({ skipped: fail, start: fail });
    const routed = await completeWithFallback(options);
    expect(routed.model.id).toBe("principal");
    expect(breakers.snapshot()).toEqual({ a: "closed" });
    expect(errors).toHaveLength(1);
  });

  it("no streaming, um erro dele nao interrompe o stream nem abre o disjuntor", async () => {
    const broken: AttemptObserver = {
      skipped: fail,
      start: () => ({ completed: fail, streamed: fail, end: fail }),
    };
    const { options, errors, breakers, providers } = route(broken);
    const routed = await streamWithFallback({ ...options, signal: new AbortController().signal });
    expect(await drain(routed.events)).toEqual(EVENTS);
    expect(routed.model.id).toBe("principal");
    expect(providers[1]?.calls).toBe(0);
    expect(breakers.snapshot()).toEqual({ a: "closed" });
    // streamed nos dois eventos e end no fim.
    expect(errors).toHaveLength(3);
  });

  it("a tentativa termina mesmo quando o fechamento do stream do provedor falha", async () => {
    const ends: unknown[] = [];
    const observer: AttemptObserver = {
      skipped: () => undefined,
      start: () => ({ completed: () => undefined, streamed: () => undefined, end: (error) => ends.push(error) }),
    };
    const { options } = route(observer, [provider("a", { brokenReturn: true }), provider("b")]);
    const routed = await streamWithFallback({ ...options, signal: new AbortController().signal });
    await expect(drain(routed.events)).rejects.toThrow("fechamento quebrado");
    // O stream chegou ao fim antes do fechamento: a tentativa termina sem erro, uma vez só.
    expect(ends).toEqual([undefined]);
  });
});
