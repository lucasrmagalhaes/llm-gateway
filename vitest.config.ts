import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 20_000,
    // O teste com o SDK oficial sobe um servidor real no beforeAll. Em máquina carregada o padrão de 10 s não basta.
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // index.ts só liga o servidor. redis-store.ts é exercitado no CI, contra um Redis de verdade.
      exclude: ["src/index.ts", "src/store/redis-store.ts"],
      reporter: ["text", "text-summary"],
      thresholds: { statements: 92, branches: 80, functions: 92, lines: 94 },
    },
  },
});
