import type { InlineKeyboardMarkup } from "grammy/types";
import { z as zod } from "zod";
import { type EVENT, type RESPONSE, TOOL } from "../constants.ts";
import type { AudioInput } from "../interactions.ts";
import { CLEAR_SCOPE, COMMAND, COMMAND_ENTITY, MENU_ACTION, PAGE } from "./constants.ts";

const COMMAND_PATTERN = /^\/(\w+)(?:@(\w+))?(?=\s|$)/;
const COMMAND_NAMES = Object.values(COMMAND);
export type CommandName = (typeof COMMAND_NAMES)[number] | "unknown" | "other";
type CommandEntity = { type: string; offset: number; length?: number | undefined };

export function parseCommand(text: string, username: string, entities?: CommandEntity[]): CommandName | undefined {
  const entity = entities?.find((entity) => entity.type === COMMAND_ENTITY && entity.offset === 0);
  const match = COMMAND_PATTERN.exec(text);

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
  const command = COMMAND_NAMES.find((name) => name === requested);

  return command ?? "unknown";
}

export { type AudioInput, audioSchema, mediaSchema } from "../interactions.ts";
export { type AdminPolicy, DEFAULT_POLICY } from "../preferences.ts";

import { modeSchema, routes } from "../storage/ai.ts";
export const menuAction = zod.discriminatedUnion("kind", [
  zod.strictObject({ kind: zod.literal("access"), name: zod.enum(TOOL), local: zod.boolean(), enabled: zod.boolean() }),
  zod.object({
    kind: zod.literal("ai"),
    mode: modeSchema.optional(),
    route: zod.enum(routes).optional(),
    model: zod.string().optional(),
    percent: zod.union([zod.literal(25), zod.literal(50), zod.literal(100)]).optional(),
  }),
  zod.object({ kind: zod.literal(MENU_ACTION.VIEW), page: zod.enum(PAGE), offset: zod.int().nonnegative().optional() }),
  zod.object({ kind: zod.literal(MENU_ACTION.BUSINESS_POLICY), all: zod.boolean() }),
  zod.object({ kind: zod.literal(MENU_ACTION.DIALOG), id: zod.string() }),
  zod.object({ kind: zod.literal(MENU_ACTION.DIALOG_ACCESS), id: zod.string(), enabled: zod.boolean() }),
  zod.object({ kind: zod.literal(MENU_ACTION.REACTIONS_ENABLED), enabled: zod.boolean() }),
  zod.object({ kind: zod.literal(MENU_ACTION.REACTION_PROBABILITY), value: zod.number().min(0).max(1) }),
  zod.object({ kind: zod.literal(MENU_ACTION.RESET_REACTIONS) }),
  zod.object({ kind: zod.literal(MENU_ACTION.TOOLS), id: zod.string() }),
  zod.object({ kind: zod.literal(MENU_ACTION.TOOL), id: zod.string(), name: zod.enum(TOOL), enabled: zod.boolean() }),
  zod.object({ kind: zod.literal(MENU_ACTION.CONFIRM), scope: zod.enum(CLEAR_SCOPE), id: zod.string().optional() }),
  zod.object({ kind: zod.literal(MENU_ACTION.CLEAR), scope: zod.enum(CLEAR_SCOPE), id: zod.string().optional() }),
  zod.object({ kind: zod.literal(MENU_ACTION.TRANSCRIBE) }),
  zod.object({ kind: zod.literal(MENU_ACTION.CLOSE) }),
]);
export type MenuAction = zod.infer<typeof menuAction>;
export type PageAction = Extract<MenuAction, { kind: typeof MENU_ACTION.VIEW }>;

export type MenuView = { refreshTools?: boolean; refreshAI?: boolean; text: string; buttons: { label: string; action: MenuAction }[][] };
export type AdminEvent =
  | { kind: typeof EVENT.COMMAND; ownerId: string; messageId: string; command: CommandName; audio?: AudioInput }
  | { kind: typeof EVENT.AUDIO; ownerId: string; audio: AudioInput }
  | { kind: typeof EVENT.ORDINARY_CALLBACK; ownerId: string; callbackId: string; chatId: string; messageId: string; data: string; authorized: boolean };
export type AdminResponse = {
  refreshTools?: boolean;
  refreshAI?: boolean;
  kind: typeof RESPONSE.ADMIN_SEND | typeof RESPONSE.ADMIN_EDIT;
  ownerId: string;
  messageId?: string;
  token?: string;
  text: string;
  keyboard: InlineKeyboardMarkup;
};

export { probabilityAllows } from "../probability.ts";
