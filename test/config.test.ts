import { describe, expect, it } from "vitest";
import { authenticate, keyId, loadConfig, parseKeys, secretsMatch } from "../src/config.js";

describe("configuracao", () => {
  it("usa padroes seguros fora de producao", () => {
    const config = loadConfig({});
    expect(config.port).toBe(8080);
    expect(config.host).toBe("127.0.0.1");
    expect(config.keys.map((key) => key.userId)).toEqual(["lucas"]);
    expect(config.exactCacheEnabled).toBe(true);
    expect(config.semanticCacheEnabled).toBe(false);
    expect(config.mockFallbackEnabled).toBe(true);
    expect(config.publicStats).toBe(true);
    expect(config.langfuseSendContent).toBe(false);
  });

  it("em producao exige chaves, fecha as metricas e tira o mock da reserva", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/GATEWAY_KEYS/);
    const config = loadConfig({ NODE_ENV: "production", GATEWAY_KEYS: "sk-a:ana:10:60" });
    expect(config.host).toBe("0.0.0.0");
    expect(config.publicStats).toBe(false);
    expect(config.mockFallbackEnabled).toBe(false);
  });

  it.each([
    ["PORT", "-1"],
    ["PORT", "70000"],
    ["PORT", "abc"],
    ["CIRCUIT_FAILURE_THRESHOLD", "0"],
    ["CIRCUIT_FAILURE_THRESHOLD", "1.5"],
    ["CACHE_TTL_SECONDS", "0"],
    ["SEMANTIC_THRESHOLD", "7"],
    ["SEMANTIC_THRESHOLD", "-0.1"],
    ["PROVIDER_TIMEOUT_MS", "0"],
    ["DEFAULT_MAX_TOKENS", "100000"],
    ["GUARDRAIL_MODE", "talvez"],
    ["EXACT_CACHE_ENABLED", "sim"],
  ])("recusa %s=%s", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });

  it("aceita limiar semantico fracionario", () => {
    expect(loadConfig({ SEMANTIC_THRESHOLD: "0.9" }).semanticThreshold).toBe(0.9);
  });
});

describe("chaves do gateway", () => {
  it("le o formato curto e o JSON", () => {
    const short = parseKeys("sk-a:ana:10:60, sk-b:bia:0.5:5", "production");
    expect(short).toMatchObject([
      { secret: "sk-a", userId: "ana", dailyBudgetUsd: 10, rpm: 60 },
      { secret: "sk-b", userId: "bia", dailyBudgetUsd: 0.5, rpm: 5 },
    ]);
    const json = parseKeys('[{"key":"sk-c","userId":"caio","dailyBudgetUsd":1,"rpm":2}]', "production");
    expect(json[0]).toMatchObject({ secret: "sk-c", userId: "caio", dailyBudgetUsd: 1, rpm: 2 });
  });

  it("identifica a chave por hash, sem guardar o segredo no id", () => {
    const [key] = parseKeys("sk-segredo:ana:1:1", "production");
    expect(key?.id).toBe(keyId("sk-segredo"));
    expect(key?.id).not.toContain("segredo");
  });

  it.each([
    ["formato incompleto", "sk-a:ana:10"],
    ["orcamento negativo", "sk-a:ana:-1:10"],
    ["rpm zero", "sk-a:ana:1:0"],
    ["rpm fracionario", "sk-a:ana:1:1.5"],
    ["usuario vazio", "sk-a::1:1"],
    ["JSON que nao e lista", '[{"key":"sk-a"}]'],
  ])("recusa %s", (_label, raw) => {
    expect(() => parseKeys(raw, "production")).toThrow();
  });

  it("autentica pelo cabecalho Bearer", () => {
    const keys = parseKeys("sk-a:ana:10:60", "production");
    expect(authenticate("Bearer sk-a", keys).userId).toBe("ana");
    expect(() => authenticate(undefined, keys)).toThrow(/Authorization/);
    expect(() => authenticate("Basic sk-a", keys)).toThrow(/Authorization/);
    expect(() => authenticate("Bearer sk-errada", keys)).toThrow(/invalida/);
    expect(secretsMatch("abc", "abc")).toBe(true);
    expect(secretsMatch("abc", "abd")).toBe(false);
    expect(secretsMatch("abc", "abcd")).toBe(false);
  });
});
