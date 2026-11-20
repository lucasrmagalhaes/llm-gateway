import type { AppConfig } from "../config.js";
import type { Provider } from "../types.js";
import { createAnthropicProvider } from "./anthropic.js";
import type { FetchImpl } from "./http.js";
import { createGeminiProvider } from "./gemini.js";
import { createGroqProvider } from "./groq.js";
import { createMockProvider } from "./mock.js";
import { createOpenAIProvider } from "./openai.js";

export function createProviders(config: AppConfig, fetchImpl: FetchImpl = fetch): Map<string, Provider> {
  const providers = [
    createOpenAIProvider({ apiKey: config.openaiApiKey, baseUrl: config.openaiBaseUrl, fetchImpl }),
    createAnthropicProvider({ apiKey: config.anthropicApiKey, fetchImpl }),
    createGeminiProvider({ apiKey: config.geminiApiKey, fetchImpl }),
    createGroqProvider({ apiKey: config.groqApiKey, baseUrl: config.groqBaseUrl, fetchImpl }),
    createMockProvider(config.mockLatencyMs),
  ];
  return new Map(providers.map((provider) => [provider.name, provider]));
}
