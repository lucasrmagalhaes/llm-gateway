import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import { slug } from "../scripts/docs-examples.js";

const FILES = [
  "README.md",
  "README.en.md",
  "CONTRIBUTING.md",
  ...readdirSync("docs").map((name) => join("docs", name)),
].filter((file) => file.endsWith(".md"));

/** Tira blocos e trechos de código, onde colchetes e parênteses não são links. */
function prose(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

function anchors(markdown: string): Set<string> {
  const found = new Set<string>();
  for (const match of markdown.replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6}\s+(.+)$/gm)) {
    found.add(slug((match[1] ?? "").trim()));
  }
  return found;
}

describe("links da documentação", () => {
  it.each(FILES)("%s só aponta para arquivos e títulos que existem", (file) => {
    const broken: string[] = [];
    for (const match of prose(readFileSync(file, "utf8")).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1] ?? "";
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [path = "", anchor] = target.split("#");
      const resolved = path ? normalize(join(dirname(file), path)) : file;
      if (!existsSync(resolved)) {
        broken.push(`${target}: arquivo não existe`);
        continue;
      }
      if (
        anchor &&
        resolved.endsWith(".md") &&
        !anchors(readFileSync(resolved, "utf8")).has(decodeURIComponent(anchor))
      ) {
        broken.push(`${target}: título não existe`);
      }
    }
    expect(broken).toEqual([]);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

describe("docs/API.md", () => {
  it("lista todo código de erro que o gateway devolve", () => {
    const codes = new Set<string>();
    for (const file of sourceFiles("src")) {
      const source = readFileSync(file, "utf8");
      // O código é o último argumento de GatewayError e de badRequest, e o campo code dos erros montados à mão.
      for (const match of source.matchAll(/(?:new GatewayError|badRequest)\([\s\S]*?"([a-z_]+)",?\s*\)/g))
        codes.add(match[1] ?? "");
      for (const match of source.matchAll(/code: "([a-z_]+)"/g)) codes.add(match[1] ?? "");
      for (const match of source.matchAll(/"(missing_api_key|invalid_api_key)"/g)) codes.add(match[1] ?? "");
    }
    expect(codes.size).toBeGreaterThanOrEqual(18);
    const api = readFileSync("docs/API.md", "utf8");
    const missing = [...codes].filter((code) => !api.includes(`\`${code}\``));
    expect(missing).toEqual([]);
  });
});
