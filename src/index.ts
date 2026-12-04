import { buildApp } from "./app.js";
import { type AppConfig, loadConfig } from "./config.js";
import { startTracing } from "./observability/otel.js";

function loadConfigOrExit(): AppConfig {
  try {
    return loadConfig(process.env);
  } catch (error) {
    // Erro de configuração é do operador: uma linha clara vale mais que um stack trace.
    console.error(`Configuracao invalida: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const config = loadConfigOrExit();
const tracing = await startTracing(config.otelServiceName, config.otelEndpoint);
const app = await buildApp({ env: process.env });

const shutdown = async () => {
  await app.close();
  await tracing.shutdown();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

await app.listen({ port: config.port, host: config.host });
