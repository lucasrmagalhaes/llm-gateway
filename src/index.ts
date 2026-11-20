import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { startTracing } from "./observability/otel.js";

const config = loadConfig(process.env);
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
