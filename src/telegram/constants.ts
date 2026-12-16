import { CONVERSATION_MODE, MINUTE_MS, SECOND_MS } from "../constants.ts";

export const POLL_LIMIT = 100;
export const POLL_TIMEOUT_SECONDS = 30;
export const ACTION_TIMEOUT_MS = 10 * SECOND_MS;
export const MENU_LIFETIME_MS = 15 * MINUTE_MS;
export const CALLBACK_PREFIX = "ig:";
export const CALLBACK_MAX_BYTES = 64;
export const PRIVATE_CHAT = "private";
export const COMMAND_ENTITY = "bot_command";
export const COMMAND = { START: "start", SETTINGS: "settings", TRANSCRIBE: "transcribe", CLEAR: "clear", CANCEL: "cancel" } as const;

export const PAGE = { START: "start", SETTINGS: "settings", BUSINESS: "business", REACTIONS: "reactions", MEMORY: "memory", TOOLS: "tools" } as const;
export const CLEAR_SCOPE = { ...CONVERSATION_MODE, ALL: "all" } as const;
export const MENU_ACTION = {
  VIEW: "view",
  BUSINESS_POLICY: "business_policy",
  DIALOG: "dialog",
  DIALOG_ACCESS: "dialog_access",
  REACTIONS_ENABLED: "reactions_enabled",
  REACTION_PROBABILITY: "reaction_probability",
  RESET_REACTIONS: "reset_reactions",
  TOOLS: "tools",
  TOOL: "tool",
  CONFIRM: "confirm",
  CLEAR: "clear",
  TRANSCRIBE: "transcribe",
  CLOSE: "close",
} as const;

export const MAX_TEXT_LENGTH = 4096;
