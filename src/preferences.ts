import { z as zod } from "zod";
import { DEFAULT_REACTION_PROBABILITY, DEFAULT_REACTIONS_ENABLED, MAX_INTERACTIONS, type TOOL } from "./constants.ts";

export const preferencesSchema = zod.object({
  businessAll: zod.boolean(),
  reactionsEnabled: zod.boolean().nullable(),
  reactionProbability: zod.number().min(0).max(1).nullable(),
});
export type Preferences = zod.infer<typeof preferencesSchema>;

export type ToolPolicy = Record<(typeof TOOL)[keyof typeof TOOL], boolean>;

export type AdminPolicy = {
  reactionsEnabled: boolean;
  reactionProbability: number;
  maxInteractions: number;
  tools: ToolPolicy;
};

export const DEFAULT_POLICY: AdminPolicy = {
  reactionsEnabled: DEFAULT_REACTIONS_ENABLED,
  reactionProbability: DEFAULT_REACTION_PROBABILITY,
  maxInteractions: MAX_INTERACTIONS,
  tools: { tavily: false, wikipedia: false, deepl: false },
};
