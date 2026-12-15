import { createHash } from "node:crypto";
import type { InlineKeyboardMarkup } from "grammy/types";
import { z } from "zod";

export const commandNames = [
  "start",
  "settings",
  "transcribe",
  "clear",
  "cancel",
] as const;
export type CommandName = (typeof commandNames)[number] | "unknown" | "other";
export function parseCommand(
  text: string,
  username: string,
  entities?: { type: string; offset: number; length?: number | undefined }[],
): CommandName | undefined {
  const entity = entities?.find(
    (e) => e.type === "bot_command" && e.offset === 0,
  );
  const match = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?=\s|$)/.exec(text);
  if (!match) return undefined;
  if (entity?.length !== undefined && entity.length !== match[0].length)
    return undefined;
  if (entities && !entity) return undefined;
  if (match[2] && match[2].toLowerCase() !== username.toLowerCase())
    return "other";
  const command = commandNames.find((name) => name === match[1]?.toLowerCase());
  return command ?? "unknown";
}
export const mediaSchema = z.object({
  file_id: z.string().min(1).max(1024),
  file_size: z.int().nonnegative().optional(),
  duration: z.int().nonnegative().optional(),
});
export const audioSchema = mediaSchema.extend({
  kind: z.enum(["voice", "audio"]),
  messageId: z.string(),
});
export type AudioInput = z.infer<typeof audioSchema>;
export const preferencesSchema = z.object({
  businessAll: z.boolean(),
  reactionsEnabled: z.boolean().nullable(),
  reactionProbability: z.number().min(0).max(1).nullable(),
});
export type Preferences = z.infer<typeof preferencesSchema>;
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
export const menuAction = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("view"),
    page: z.enum([
      "start",
      "settings",
      "business",
      "reactions",
      "memory",
      "tools",
    ]),
    offset: z.int().nonnegative().optional(),
  }),
  z.object({ kind: z.literal("business_policy"), all: z.boolean() }),
  z.object({ kind: z.literal("dialog"), id: z.string() }),
  z.object({
    kind: z.literal("dialog_access"),
    id: z.string(),
    enabled: z.boolean(),
  }),
  z.object({ kind: z.literal("reactions_enabled"), enabled: z.boolean() }),
  z.object({
    kind: z.literal("reaction_probability"),
    value: z.number().min(0).max(1),
  }),
  z.object({ kind: z.literal("reset_reactions") }),
  z.object({ kind: z.literal("tools"), id: z.string() }),
  z.object({
    kind: z.literal("tool"),
    id: z.string(),
    name: z.enum(["tavily", "wikipedia", "deepl"]),
    enabled: z.boolean(),
  }),
  z.object({
    kind: z.literal("confirm"),
    scope: z.enum(["ordinary", "inline", "business", "all"]),
    id: z.string().optional(),
  }),
  z.object({
    kind: z.literal("clear"),
    scope: z.enum(["ordinary", "inline", "business", "all"]),
    id: z.string().optional(),
  }),
  z.object({ kind: z.literal("transcribe") }),
  z.object({ kind: z.literal("close") }),
]);
export type MenuAction = z.infer<typeof menuAction>;
export type MenuView = {
  text: string;
  buttons: { label: string; action: MenuAction }[][];
};
export type AdminEvent =
  | {
      kind: "command";
      ownerId: string;
      messageId: string;
      command: CommandName;
      audio?: AudioInput;
    }
  | { kind: "audio"; ownerId: string; audio: AudioInput }
  | {
      kind: "ordinary_callback";
      ownerId: string;
      callbackId: string;
      chatId: string;
      messageId: string;
      data: string;
      authorized: boolean;
    };
export type AdminResponse = {
  kind: "admin_send" | "admin_edit";
  ownerId: string;
  messageId?: string;
  token?: string;
  text: string;
  keyboard: InlineKeyboardMarkup;
};
export const menuLifetime = 15 * 60 * 1000;

export function probabilityAllows(
  identity: readonly string[],
  probability: number,
) {
  if (!Number.isFinite(probability) || probability < 0 || probability > 1)
    return false;
  return (
    createHash("sha256")
      .update(JSON.stringify(identity))
      .digest()
      .readUInt32BE(0) /
      4294967296 <
    probability
  );
}
