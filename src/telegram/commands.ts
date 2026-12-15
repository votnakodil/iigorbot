import type { InlineKeyboardMarkup } from "grammy/types";
import { z as zod } from "zod";
import type { AudioInput } from "../interactions.ts";

export const commandNames = ["start", "settings", "transcribe", "clear", "cancel"] as const;
export type CommandName = (typeof commandNames)[number] | "unknown" | "other";

export function parseCommand(
  text: string,
  username: string,
  entities?: { type: string; offset: number; length?: number | undefined }[],
): CommandName | undefined {
  const entity = entities?.find((entity) => entity.type === "bot_command" && entity.offset === 0);
  const match = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?=\s|$)/.exec(text);
  if (!match) {
    return undefined;
  }
  if (entity?.length !== undefined && entity.length !== match[0].length) {
    return undefined;
  }
  if (entities && !entity) {
    return undefined;
  }
  if (match[2] && match[2].toLowerCase() !== username.toLowerCase()) {
    return "other";
  }

  const requested = match[1]?.toLowerCase();
  const command = commandNames.find((name) => name === requested);
  return command ?? "unknown";
}

export { type AudioInput, audioSchema, mediaSchema } from "../interactions.ts";
export { type AdminPolicy, defaultPolicy } from "../preferences.ts";

export const menuAction = zod.discriminatedUnion("kind", [
  zod.object({
    kind: zod.literal("view"),
    page: zod.enum(["start", "settings", "business", "reactions", "memory", "tools"]),
    offset: zod.int().nonnegative().optional(),
  }),
  zod.object({ kind: zod.literal("business_policy"), all: zod.boolean() }),
  zod.object({ kind: zod.literal("dialog"), id: zod.string() }),
  zod.object({
    kind: zod.literal("dialog_access"),
    id: zod.string(),
    enabled: zod.boolean(),
  }),
  zod.object({ kind: zod.literal("reactions_enabled"), enabled: zod.boolean() }),
  zod.object({
    kind: zod.literal("reaction_probability"),
    value: zod.number().min(0).max(1),
  }),
  zod.object({ kind: zod.literal("reset_reactions") }),
  zod.object({ kind: zod.literal("tools"), id: zod.string() }),
  zod.object({
    kind: zod.literal("tool"),
    id: zod.string(),
    name: zod.enum(["tavily", "wikipedia", "deepl"]),
    enabled: zod.boolean(),
  }),
  zod.object({
    kind: zod.literal("confirm"),
    scope: zod.enum(["ordinary", "inline", "business", "all"]),
    id: zod.string().optional(),
  }),
  zod.object({
    kind: zod.literal("clear"),
    scope: zod.enum(["ordinary", "inline", "business", "all"]),
    id: zod.string().optional(),
  }),
  zod.object({ kind: zod.literal("transcribe") }),
  zod.object({ kind: zod.literal("close") }),
]);
export type MenuAction = zod.infer<typeof menuAction>;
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

export { probabilityAllows } from "../probability.ts";
