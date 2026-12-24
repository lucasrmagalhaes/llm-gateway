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

// Sem destino configurado, volta desligada sem importar o SDK. Uma falha ao ligar vira aviso.
const observability = await startTelemetry(config);

let app: FastifyInstance;
try {
  app = await buildApp({ env: process.env, telemetry: observability.telemetry });
} catch (error) {
  exitWithConfigError(error);
}
for (const warning of observability.warnings) app.log.warn(warning);

const shutdown = async () => {
  await app.close();
  await observability.shutdown();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

await app.listen({ port: config.port, host: config.host });
