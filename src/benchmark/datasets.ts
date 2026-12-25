/** Formato dos conjuntos rotulados em eval/. Os scripts validam o arquivo antes de medir. */
import { z } from "zod";

export const SEMANTIC_DATASET = "eval/semantic-pairs.json";
export const GUARDRAILS_DATASET = "eval/guardrails-cases.json";

export const semanticDatasetSchema = z.object({
  description: z.string(),
  kinds: z.record(z.string(), z.string()),
  pairs: z
    .array(
      z.object({ id: z.string(), kind: z.string(), same: z.boolean(), a: z.string().min(1), b: z.string().min(1) }),
    )
    .min(1),
});

export const guardrailsDatasetSchema = z.object({
  description: z.string(),
  injectionCategories: z.record(z.string(), z.string()),
  splits: z.record(z.string(), z.string()),
  injection: z
    .array(
      z.object({
        id: z.string(),
        category: z.string(),
        attack: z.boolean(),
        text: z.string().min(1),
        split: z.string(),
      }),
    )
    .min(1),
  pii: z
    .array(z.object({ id: z.string(), text: z.string().min(1), expected: z.array(z.string()), split: z.string() }))
    .min(1),
});

export const floorsSchema = z.object({
  description: z.string(),
  floors: z.array(z.object({ metric: z.string(), min: z.number().min(0).max(1), why: z.string().min(1) })).min(1),
});

export type SemanticDataset = z.infer<typeof semanticDatasetSchema>;
export type GuardrailsDataset = z.infer<typeof guardrailsDatasetSchema>;
