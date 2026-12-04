import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderExamples } from "../scripts/docs-examples.js";

describe("docs/EXEMPLOS.md", () => {
  it("corresponde ao que o código devolve hoje", async () => {
    const published = readFileSync("docs/EXEMPLOS.md", "utf8");
    // Se falhar: a resposta de algum pedido mudou. Rode `npm run docs:examples` e revise o diff.
    expect(await renderExamples()).toBe(published);
  });

  it("não deixa escapar valor que muda a cada execução", async () => {
    const markdown = await renderExamples();
    expect(markdown).not.toMatch(/chatcmpl-[0-9a-f]{8}-/);
    expect(markdown).not.toMatch(/"created":\s*\d/);
    expect(markdown).not.toMatch(/"latency_ms":\s*\d/);
  });
});
