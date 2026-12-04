import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Catalog, DEFAULT_CATALOG, loadCatalog } from "../src/catalog.js";
import { createApp, DEMO_KEY, fakeUpstreams, openAiReply, postChat } from "./helpers/app.js";

function catalogFile(content: unknown): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "catalogo-")), "catalog.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

const custom = {
  id: "modelo-novo",
  provider: "openai",
  upstreamModel: "id-no-provedor",
  inputPerMillion: 2,
  outputPerMillion: 8,
  fallbacks: ["mock"],
  description: "cadastrado por arquivo",
};

describe("catalogo de modelos", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("o catalogo padrao e consistente: ids unicos e reservas que existem", () => {
    expect(new Set(DEFAULT_CATALOG.map((model) => model.id)).size).toBe(DEFAULT_CATALOG.length);
    expect(() => new Catalog()).not.toThrow();
    expect(new Catalog().get("auto")?.provider).toBe("virtual");
    expect(new Catalog().get("nao-existe")).toBeUndefined();
  });

  it("sem arquivo usa o padrao; com arquivo, substitui pelo id e acrescenta o que e novo", () => {
    expect(loadCatalog("").list()).toHaveLength(DEFAULT_CATALOG.length);

    const catalog = loadCatalog(
      catalogFile([
        custom,
        { id: "gpt-4o-mini", provider: "openai", upstreamModel: "outro-id", inputPerMillion: 1, outputPerMillion: 2 },
      ]),
    );
    expect(catalog.list()).toHaveLength(DEFAULT_CATALOG.length + 1);
    expect(catalog.get("modelo-novo")).toMatchObject({ upstreamModel: "id-no-provedor", fallbacks: ["mock"] });
    expect(catalog.get("gpt-4o-mini")).toMatchObject({ upstreamModel: "outro-id", inputPerMillion: 1, fallbacks: [] });
    expect(catalog.get("mock")).toBeDefined();
  });

  it.each([
    ["arquivo que nao existe", "/caminho/que/nao/existe.json", /Nao foi possivel ler/],
    ["JSON quebrado", catalogFile("{ nao e json"), /Nao foi possivel ler/],
    ["objeto em vez de lista", catalogFile({ modelos: [] }), /Catalogo invalido/],
    ["provedor desconhecido", catalogFile([{ ...custom, provider: "acme" }]), /Catalogo invalido.*provider/],
    ["preco negativo", catalogFile([{ ...custom, inputPerMillion: -1 }]), /Catalogo invalido.*inputPerMillion/],
    ["campo com nome errado", catalogFile([{ ...custom, preco: 1 }]), /Catalogo invalido/],
    ["reserva que nao existe", catalogFile([{ ...custom, fallbacks: ["fantasma"] }]), /fantasma/],
    ["reserva para si mesmo", catalogFile([{ ...custom, fallbacks: ["modelo-novo"] }]), /a si mesmo/],
  ])("recusa %s", (_label, file, message) => {
    expect(() => loadCatalog(file)).toThrow(message);
  });

  it("o exemplo publicado no repositorio e valido", () => {
    const catalog = loadCatalog("catalog.example.json");
    expect(catalog.get("meu-modelo-de-reserva")?.provider).toBe("groq");
    expect(catalog.get("gpt-4o-mini")?.fallbacks).toEqual(["meu-modelo-de-reserva", "mock"]);
  });

  it("o gateway roteia, cobra e lista pelo catalogo do arquivo", async () => {
    const upstreams = fakeUpstreams({
      openai: () => openAiReply("ok", { prompt_tokens: 1000, completion_tokens: 1000 }),
    });
    const app = await createApp(
      { OPENAI_API_KEY: "a", GATEWAY_CATALOG_FILE: catalogFile([custom]) },
      { fetchImpl: upstreams.fetchImpl },
    );
    apps.push(app);

    const response = await postChat(app, { model: "modelo-novo", messages: [{ role: "user", content: "oi" }] });
    expect(response.json().gateway).toMatchObject({
      provider: "openai",
      served_model: "modelo-novo",
      upstream_model: "upstream",
    });
    // 1000 tokens a 2 USD e 1000 a 8 USD por milhao.
    expect(response.json().gateway.cost_usd).toBeCloseTo(0.01, 9);
    expect(upstreams.calls[0]?.body.model).toBe("id-no-provedor");

    const models = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${DEMO_KEY}` },
    });
    expect(models.json().data.map((model: { id: string }) => model.id)).toContain("modelo-novo");
  });

  it("um catalogo invalido impede a subida", async () => {
    await expect(createApp({ GATEWAY_CATALOG_FILE: catalogFile([{ id: "x" }]) })).rejects.toThrow(/Catalogo invalido/);
  });
});
