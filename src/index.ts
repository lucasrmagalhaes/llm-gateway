import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { type AppConfig, loadConfig } from "./config.js";
import { startTelemetry } from "./observability/otel.js";

/** Erro de configuração é do operador: uma linha clara vale mais que um stack trace. */
function exitWithConfigError(error: unknown): never {
  console.error(`Configuracao invalida: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

let config: AppConfig;
try {
  config = loadConfig(process.env);
} catch (error) {
  exitWithConfigError(error);
}

// Antes do app: os provedores globais do OpenTelemetry precisam existir quando a telemetria é montada.
const telemetry = await startTelemetry(config);

let app: FastifyInstance;
try {
  app = await buildApp({ env: process.env });
} catch (error) {
  exitWithConfigError(error);
}

const shutdown = async () => {
  await app.close();
  await telemetry.shutdown();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

await app.listen({ port: config.port, host: config.host });
