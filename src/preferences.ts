import { z as zod } from "zod";

export const preferencesSchema = zod.object({
  businessAll: zod.boolean(),
  reactionsEnabled: zod.boolean().nullable(),
  reactionProbability: zod.number().min(0).max(1).nullable(),
});
export type Preferences = zod.infer<typeof preferencesSchema>;
export type ToolPolicy = {
  tavily: boolean;
  wikipedia: boolean;
  deepl: boolean;
};
export type AdminPolicy = {
  reactionsEnabled: boolean;
  reactionProbability: number;
  maxInteractions: number;
  tools: ToolPolicy;
};
export const defaultPolicy: AdminPolicy = {
  reactionsEnabled: true,
  reactionProbability: 0.7,
  maxInteractions: 10,
  tools: { tavily: false, wikipedia: false, deepl: false },
};
