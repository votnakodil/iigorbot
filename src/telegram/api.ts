import { AbortController as GrammyAbortController } from "abort-controller";
import { Api, GrammyError, HttpError } from "grammy";
import type { InlineKeyboardMarkup, InlineQueryResultArticle, ReactionTypeEmoji, Update } from "grammy/types";
import { CONVERSATION_MODE, POSITIVE_ID, SECOND_MS } from "../constants.ts";
import { MESSAGE } from "./messages.ts";

const API_TIMEOUT_SECONDS = 40;
const MAX_RETRIES = 7;
const MAX_RETRY_AFTER_SECONDS = 3600;
const MAX_RETRY_DELAY_MS = 30 * SECOND_MS;
const INITIAL_RETRY_DELAY_MS = 500;
const RATE_LIMIT = 429;
const UNCERTAIN_OUTCOME = "outbound operation failed or uncertain";

export type PollingRequest = { offset?: number; timeout: number; limit: number; allowed_updates: Exclude<keyof Update, "update_id">[] };
export type TextDestination = { mode: typeof CONVERSATION_MODE.ORDINARY; chatId: string } | { mode: typeof CONVERSATION_MODE.BUSINESS; chatId: string; connectionId: string };
export type ReactionDestination =
  | { mode: typeof CONVERSATION_MODE.ORDINARY; chatId: string; messageId: string }
  | { mode: typeof CONVERSATION_MODE.BUSINESS; chatId: string; messageId: string; connectionId: string }
  | { mode: typeof CONVERSATION_MODE.INLINE; inlineId: string };
export interface ResponseTransport {
  getBusinessConnection(id: string, signal: AbortSignal): Promise<unknown>;
  sendAdminMessage(chatId: string, text: string, keyboard: InlineKeyboardMarkup, signal: AbortSignal): Promise<unknown>;
  editAdminMessage(chatId: string, messageId: number, text: string, keyboard: InlineKeyboardMarkup, signal: AbortSignal): Promise<unknown>;
  sendTyping(destination: TextDestination, signal: AbortSignal): Promise<boolean>;
  sendMessage(destination: TextDestination, text: string, signal: AbortSignal): Promise<unknown>;
  answerInlineQuery(queryId: string, results: readonly InlineQueryResultArticle[], signal: AbortSignal): Promise<unknown>;
  editInlineMessage(inlineId: string, text: string, signal: AbortSignal): Promise<unknown>;
  answerCallbackQuery(id: string, signal: AbortSignal): Promise<unknown>;
  setMessageReaction(destination: ReactionDestination, emoji: ReactionTypeEmoji["emoji"], signal: AbortSignal): Promise<boolean>;
}
export interface TelegramTransport extends Partial<ResponseTransport> {
  getMe(signal: AbortSignal): Promise<unknown>;
  getUpdates(request: PollingRequest, signal: AbortSignal): Promise<unknown>;
}

async function withSignal<T>(signal: AbortSignal, action: (signal: GrammyAbortController["signal"]) => Promise<T>) {
  signal.throwIfAborted();
  const controller = new GrammyAbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await action(controller.signal);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function validChatId(chatId: string) {
  return POSITIVE_ID.test(chatId) && Number.isSafeInteger(Number(chatId));
}

export function createTelegramTransport(token: string, fetchOverride?: (url: string | URL, options: unknown) => Promise<Response>): TelegramTransport & ResponseTransport {
  const api = new Api(token, { timeoutSeconds: API_TIMEOUT_SECONDS, sensitiveLogs: false, ...(fetchOverride ? { fetch: fetchOverride } : {}) });
  return {
    sendAdminMessage: (chatId, text, keyboard, signal) =>
      outbound(signal, (inner) => {
        if (!validChatId(chatId)) {
          throw new TelegramFailure("invalid administrative chat");
        }
        return api.sendMessage(chatId, text, { reply_markup: keyboard }, inner);
      }),
    editAdminMessage: async (chatId, messageId, text, keyboard, signal) => {
      if (!validChatId(chatId) || !Number.isSafeInteger(messageId) || messageId <= 0) {
        throw new TelegramFailure("invalid administrative destination");
      }
      try {
        return await withSignal(signal, (inner) => api.editMessageText(chatId, messageId, text, { reply_markup: keyboard }, inner));
      } catch (error) {
        if (error instanceof GrammyError && error.error_code === 400 && error.description.includes("message is not modified")) {
          return true;
        }
        throw new TelegramFailure(UNCERTAIN_OUTCOME);
      }
    },
    getBusinessConnection: (id, signal) => outbound(signal, (inner) => api.getBusinessConnection(id, inner)),
    sendTyping: (destination, signal) =>
      outbound(signal, (inner) => {
        if (!validChatId(destination.chatId)) {
          throw new TelegramFailure("invalid private chat");
        }
        if (destination.mode === CONVERSATION_MODE.BUSINESS && destination.connectionId.trim()) {
          return api.sendChatAction(destination.chatId, "typing", { business_connection_id: destination.connectionId }, inner);
        }
        if (destination.mode !== CONVERSATION_MODE.ORDINARY) {
          throw new TelegramFailure("invalid typing destination");
        }
        return api.sendChatAction(destination.chatId, "typing", {}, inner);
      }),
    sendMessage: (destination, text, signal) =>
      outbound(signal, (inner) => {
        if (!validChatId(destination.chatId)) {
          throw new TelegramFailure("invalid private chat");
        }
        if (destination.mode === CONVERSATION_MODE.BUSINESS) {
          if (!destination.connectionId.trim()) {
            throw new TelegramFailure("missing business connection");
          }
          return api.sendMessage(destination.chatId, MESSAGE.BUSINESS_PREFIX + text, { business_connection_id: destination.connectionId }, inner);
        }
        if (destination.mode !== CONVERSATION_MODE.ORDINARY) {
          throw new TelegramFailure("invalid text destination");
        }
        return api.sendMessage(destination.chatId, text, {}, inner);
      }),
    answerInlineQuery: (id, results, signal) => outbound(signal, (inner) => api.answerInlineQuery(id, results, { cache_time: 0, is_personal: true }, inner)),
    editInlineMessage: async (id, text, signal) => {
      try {
        return await withSignal(signal, (inner) => api.editMessageTextInline(id, text, {}, inner));
      } catch (error) {
        if (error instanceof GrammyError && error.error_code === 400 && /^Bad Request: message is not modified(?:$|:)/i.test(error.description)) {
          return true;
        }
        throw deliveryFailure(error);
      }
    },
    answerCallbackQuery: (id, signal) => outbound(signal, (inner) => api.answerCallbackQuery(id, {}, inner)),
    setMessageReaction: async (destination, emoji, signal) => {
      if (destination.mode !== CONVERSATION_MODE.ORDINARY || !validReaction(emoji)) {
        return false;
      }
      const id = Number(destination.messageId);
      if (!validChatId(destination.chatId) || !Number.isSafeInteger(id) || id <= 0 || String(id) !== destination.messageId) {
        return false;
      }
      try {
        return await withSignal(signal, (inner) => api.setMessageReaction(destination.chatId, id, [{ type: "emoji", emoji }], { is_big: false }, inner));
      } catch (error) {
        if (error instanceof GrammyError && error.error_code === 400) {
          return false;
        }
        throw deliveryFailure(error);
      }
    },
    getMe: (signal) => withSignal(signal, (inner) => api.getMe(inner)),
    getUpdates: (request, signal) => withSignal(signal, (inner) => api.getUpdates(request, inner)),
  };
}

const STANDARD_EMOJI: ReadonlySet<string> = new Set<ReactionTypeEmoji["emoji"]>([
  "👍",
  "👎",
  "❤",
  "🔥",
  "🥰",
  "👏",
  "😁",
  "🤔",
  "🤯",
  "😱",
  "🤬",
  "😢",
  "🎉",
  "🤩",
  "🤮",
  "💩",
  "🙏",
  "👌",
  "🕊",
  "🤡",
  "🥱",
  "🥴",
  "😍",
  "🐳",
  "❤‍🔥",
  "🌚",
  "🌭",
  "💯",
  "🤣",
  "⚡",
  "🍌",
  "🏆",
  "💔",
  "🤨",
  "😐",
  "🍓",
  "🍾",
  "💋",
  "🖕",
  "😈",
  "😴",
  "😭",
  "🤓",
  "👻",
  "👨‍💻",
  "👀",
  "🎃",
  "🙈",
  "😇",
  "😨",
  "🤝",
  "✍",
  "🤗",
  "🫡",
  "🎅",
  "🎄",
  "☃",
  "💅",
  "🤪",
  "🗿",
  "🆒",
  "💘",
  "🙉",
  "🦄",
  "😘",
  "💊",
  "🙊",
  "😎",
  "👾",
  "🤷‍♂",
  "🤷",
  "🤷‍♀",
  "😡",
]);

export function validReaction(emoji: unknown): emoji is ReactionTypeEmoji["emoji"] {
  return typeof emoji === "string" && STANDARD_EMOJI.has(emoji);
}

async function outbound<T>(signal: AbortSignal, action: (inner: GrammyAbortController["signal"]) => Promise<T>): Promise<T> {
  try {
    return await withSignal(signal, action);
  } catch (error) {
    throw deliveryFailure(error);
  }
}

export class TelegramFailure extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Telegram gateway: ${code}`);
    this.code = code;
  }
}

export class DeliveryRefusal extends TelegramFailure {
  readonly retryMs: number | undefined;

  constructor(retryMs?: number) {
    super("outbound operation refused");
    const valid = retryMs !== undefined && Number.isSafeInteger(retryMs) && retryMs > 0 && retryMs <= MAX_RETRY_AFTER_SECONDS * SECOND_MS;
    this.retryMs = valid ? retryMs : undefined;
  }
}

function deliveryFailure(error: unknown) {
  if (!(error instanceof GrammyError) || error.error_code < 400 || error.error_code >= 500 || error.error_code === 408) {
    return new TelegramFailure(UNCERTAIN_OUTCOME);
  }

  const seconds = error.parameters.retry_after;
  if (error.error_code === RATE_LIMIT && seconds && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_RETRY_AFTER_SECONDS) {
    return new DeliveryRefusal(seconds * SECOND_MS);
  }
  return new DeliveryRefusal();
}

function failureReason(code: number | undefined) {
  if (code === 409) {
    return "409 polling conflict or webhook active";
  }
  if (code === 401 || code === 403 || code === 404) {
    return "invalid credentials";
  }

  return code === undefined ? "transport failure" : String(code);
}

export async function request<T>(action: () => Promise<T>, signal: AbortSignal, log: (event: string) => void): Promise<T> {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    try {
      return await action();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TelegramFailure) {
        throw error;
      }
      const errorCode = error instanceof GrammyError ? error.error_code : undefined;
      const code = errorCode !== undefined && Number.isInteger(errorCode) && errorCode >= 100 && errorCode <= 599 ? errorCode : undefined;
      const temporary = error instanceof HttpError || code === RATE_LIMIT || (code !== undefined && code >= 500);
      if (!temporary || retry >= MAX_RETRIES) {
        throw new TelegramFailure(failureReason(code));
      }

      const retryAfter = error instanceof GrammyError && code === RATE_LIMIT ? error.parameters.retry_after : undefined;
      if (retryAfter !== undefined && (!Number.isSafeInteger(retryAfter) || retryAfter < 0 || retryAfter > MAX_RETRY_AFTER_SECONDS)) {
        throw new TelegramFailure("invalid or excessive retry_after");
      }

      const backoff = Math.min(MAX_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS * 2 ** retry);
      const delay = backoff * (0.5 + Math.random() * 0.5);
      log(`telegram retry code=${code ?? "network"} attempt=${retry + 1}`);
      await wait(Math.max(delay, (retryAfter ?? 0) * SECOND_MS), signal);
    }
  }
}

function wait(delay: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    signal.addEventListener("abort", abort, { once: true });
  });
}
