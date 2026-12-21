export const POSITIVE_ID = /^[1-9]\d*$/;
export const UPDATE_ID = /^(0|[1-9]\d*)$/;

export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
export const DAY_MS = 24 * 60 * MINUTE_MS;

// Allow one day for late updates before Telegram may reset IDs after seven idle days.
export const POLLING_RECOVERY_MS = 5 * DAY_MS;
export const DEFAULT_REACTIONS_ENABLED = true;
export const MAX_INTERACTIONS = 10;
export const DEFAULT_REACTION_PROBABILITY = 0.7;
export const DEFAULT_MANUAL_PAUSE_MS = 5 * MINUTE_MS;
export const DIALOG_PAGE_SIZE = 6;

export const CONVERSATION_MODE = { ORDINARY: "ordinary", BUSINESS: "business", INLINE: "inline" } as const;
export const CONVERSATION_STATE = { IDLE: "idle", ACTIVE: "active", WINDING_DOWN: "winding_down", CLOSED: "closed" } as const;
export const INTENT = { CONTINUE: "continue", WIND_DOWN: "wind_down", CLOSE: "close" } as const;
export const MESSAGE_ROLE = { USER: "user", ASSISTANT: "assistant", SYSTEM: "system", TOOL: "tool" } as const;
export const MESSAGE_DIRECTION = { INCOMING: "incoming", MANUAL: "manual", BOT: "bot" } as const;

export type MessageDirection = (typeof MESSAGE_DIRECTION)[keyof typeof MESSAGE_DIRECTION];

export const JOB_TYPE = { ORDINARY: "ordinary_text", BUSINESS: "business_text", INLINE: "inline_text", TRANSCRIBE: "transcribe" } as const;
export const JOB_STATUS = { QUEUED: "queued", RUNNING: "running", READY: "ready", SENDING: "sending", SENT: "sent", UNCERTAIN: "uncertain", CANCELLED: "cancelled", DEAD: "dead" } as const;

export const OUTBOX_STATE = { PENDING: "pending", SENDING: JOB_STATUS.SENDING, SENT: JOB_STATUS.SENT, CANCELLED: JOB_STATUS.CANCELLED, UNCERTAIN: JOB_STATUS.UNCERTAIN } as const;

export const COMMAND_STATUS = { PENDING: "pending", CLAIMED: "claimed", CANCELLED: "cancelled", EXPIRED: "expired" } as const;

export const UPDATE_DISPOSITION = { ACCEPTED: "accepted", DENIED: "denied", INVALID: "invalid", UNSUPPORTED: "unsupported", COMMAND: "command" } as const;

export const EVENT = {
  OWNER_EDIT: "owner_edit",
  CONNECTION: "connection",
  BUSINESS: "business",
  DELETE: "delete",
  INLINE_QUERY: "inline_query",
  INLINE_SELECTION: "inline_selection",
  CALLBACK: "callback",
  COMMAND: "command",
  AUDIO: "audio",
  ORDINARY_CALLBACK: "ordinary_callback",
} as const;

export const RESPONSE = { ANSWER: "answer", CALLBACK: "callback", ADMIN_SEND: "admin_send", ADMIN_EDIT: "admin_edit" } as const;
export const TOOL = { SEARCH: "web_search", READER: "read_page", DEEPL: "deepl" } as const;

export const MAX_GROUP_SIZE = 32;
export const MAX_REPLY_PARTS = 5;
export const MERGE_DEFAULTS = { mergeWindowMs: SECOND_MS, mergeMaxWaitMs: 5 * SECOND_MS };
export const RESULT = { REPLY: "reply", NONE: "none", HANDOFF: "handoff" } as const;
export const JOB_ERROR = {
  TIMEOUT: "timeout",
  TEMPORARY: "temporary",
  UNAVAILABLE: "unavailable",
  EXHAUSTED: "exhausted",
  RECOVERY: "recovery_failed",
  OUTPUT: "invalid_result",
  INVALID: "invalid_input",
  PROCESSOR: "processor_failed",
  REFUSED: "refused",
  UNKNOWN: "unknown_delivery",
  REACTION_REFUSED: "reaction_refused",
  REACTION_UNKNOWN: "reaction_uncertain",
} as const;

export const PROCESSOR_TIMEOUT_MS = 5 * MINUTE_MS;
export const RETRY_DELAYS = [2 * SECOND_MS, 8 * SECOND_MS];
export const MAX_ATTEMPTS = RETRY_DELAYS.length + 1;
export const NOTICE = { HANDOFF: "handoff", REQUEST: "request", INLINE: "inline", BUSINESS: "business", PARTIAL: "partial", UNKNOWN: "unknown", REFUSED: "refused" } as const;
