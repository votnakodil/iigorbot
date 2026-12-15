import { AbortController as GrammyAbortController } from "abort-controller";
import { Api, GrammyError, HttpError } from "grammy";
import type {
  InlineKeyboardMarkup,
  InlineQueryResultArticle,
  ReactionTypeEmoji,
  Update,
} from "grammy/types";

export type PollingRequest = {
  offset?: number;
  timeout: number;
  limit: number;
  allowed_updates: Exclude<keyof Update, "update_id">[];
};
export type TextDestination =
  | { mode: "ordinary"; chatId: string }
  | { mode: "business"; chatId: string; connectionId: string };
export type ReactionDestination =
  | { mode: "ordinary"; chatId: string; messageId: string }
  | {
      mode: "business";
      chatId: string;
      messageId: string;
      connectionId: string;
    }
  | { mode: "inline"; inlineId: string };
export interface ResponseTransport {
  getBusinessConnection(id: string, signal: AbortSignal): Promise<unknown>;
  sendAdminMessage(
    chatId: string,
    text: string,
    keyboard: InlineKeyboardMarkup,
    signal: AbortSignal,
  ): Promise<unknown>;
  editAdminMessage(
    chatId: string,
    messageId: number,
    text: string,
    keyboard: InlineKeyboardMarkup,
    signal: AbortSignal,
  ): Promise<unknown>;
  sendMessage(
    destination: TextDestination,
    text: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  answerInlineQuery(
    queryId: string,
    results: readonly InlineQueryResultArticle[],
    signal: AbortSignal,
  ): Promise<unknown>;
  editInlineMessage(
    inlineId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  answerCallbackQuery(id: string, signal: AbortSignal): Promise<unknown>;
  setMessageReaction(
    destination: ReactionDestination,
    emoji: ReactionTypeEmoji["emoji"],
    signal: AbortSignal,
  ): Promise<boolean>;
}
export interface TelegramTransport extends Partial<ResponseTransport> {
  getMe(signal: AbortSignal): Promise<unknown>;
  getUpdates(request: PollingRequest, signal: AbortSignal): Promise<unknown>;
}

async function withSignal<T>(
  signal: AbortSignal,
  action: (signal: GrammyAbortController["signal"]) => Promise<T>,
) {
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

export function createTelegramTransport(
  token: string,
  fetchOverride?: (url: string | URL, options: unknown) => Promise<Response>,
): TelegramTransport & ResponseTransport {
  const api = new Api(token, {
    timeoutSeconds: 40,
    sensitiveLogs: false,
    ...(fetchOverride ? { fetch: fetchOverride } : {}),
  });
  return {
    sendAdminMessage: (chatId, text, keyboard, signal) =>
      outbound(() =>
        withSignal(signal, (inner) => {
          if (
            !/^[1-9]\d*$/.test(chatId) ||
            !Number.isSafeInteger(Number(chatId))
          )
            throw new TelegramFailure("invalid administrative chat");
          return api.sendMessage(
            chatId,
            text,
            { reply_markup: keyboard },
            inner,
          );
        }),
      ),
    editAdminMessage: async (chatId, messageId, text, keyboard, signal) => {
      if (
        !/^[1-9]\d*$/.test(chatId) ||
        !Number.isSafeInteger(Number(chatId)) ||
        !Number.isSafeInteger(messageId) ||
        messageId <= 0
      )
        throw new TelegramFailure("invalid administrative destination");
      try {
        return await withSignal(signal, (inner) =>
          api.editMessageText(
            chatId,
            messageId,
            text,
            { reply_markup: keyboard },
            inner,
          ),
        );
      } catch (error) {
        if (
          error instanceof GrammyError &&
          error.error_code === 400 &&
          error.description.includes("message is not modified")
        )
          return true;
        throw new TelegramFailure("outbound operation failed or uncertain");
      }
    },
    getBusinessConnection: (id, signal) =>
      outbound(() =>
        withSignal(signal, (inner) => api.getBusinessConnection(id, inner)),
      ),
    sendMessage: (destination, text, signal) =>
      outbound(() =>
        withSignal(signal, (inner) => {
          if (
            !/^[1-9]\d*$/.test(destination.chatId) ||
            !Number.isSafeInteger(Number(destination.chatId))
          )
            throw new TelegramFailure("invalid private chat");
          if (destination.mode === "business") {
            if (!destination.connectionId)
              throw new TelegramFailure("missing business connection");
            return api.sendMessage(
              destination.chatId,
              `AI-ассистент: ${text}`,
              { business_connection_id: destination.connectionId },
              inner,
            );
          }
          if (destination.mode !== "ordinary")
            throw new TelegramFailure("invalid text destination");
          return api.sendMessage(destination.chatId, text, {}, inner);
        }),
      ),
    answerInlineQuery: (id, results, signal) =>
      outbound(() =>
        withSignal(signal, (inner) =>
          api.answerInlineQuery(
            id,
            results,
            { cache_time: 0, is_personal: true },
            inner,
          ),
        ),
      ),
    editInlineMessage: (id, text, signal) =>
      outbound(() =>
        withSignal(signal, (inner) =>
          api.editMessageTextInline(id, text, {}, inner),
        ),
      ),
    answerCallbackQuery: (id, signal) =>
      outbound(() =>
        withSignal(signal, (inner) => api.answerCallbackQuery(id, {}, inner)),
      ),
    setMessageReaction: async (destination, emoji, signal) => {
      if (destination.mode !== "ordinary" || !validReaction(emoji))
        return false;
      const id = Number(destination.messageId);
      if (
        !/^[1-9]\d*$/.test(destination.chatId) ||
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        String(id) !== destination.messageId
      )
        return false;
      try {
        return await withSignal(signal, (inner) =>
          api.setMessageReaction(
            destination.chatId,
            id,
            [{ type: "emoji", emoji }],
            { is_big: false },
            inner,
          ),
        );
      } catch {
        signal.throwIfAborted();
        return false;
      }
    },
    getMe: (signal) => withSignal(signal, (inner) => api.getMe(inner)),
    getUpdates: (request, signal) =>
      withSignal(signal, (inner) => api.getUpdates(request, inner)),
  };
}

const standardEmoji = new Set<ReactionTypeEmoji["emoji"]>([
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
export function validReaction(
  emoji: unknown,
): emoji is ReactionTypeEmoji["emoji"] {
  return (
    typeof emoji === "string" &&
    [...standardEmoji].some((value) => value === emoji)
  );
}
async function outbound<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    throw new TelegramFailure("outbound operation failed or uncertain");
  }
}
export class TelegramFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Telegram gateway: ${code}`);
    this.code = code;
  }
}

export async function request<T>(
  action: () => Promise<T>,
  signal: AbortSignal,
  log: (event: string) => void,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    try {
      return await action();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TelegramFailure) throw error;
      const code =
        error instanceof GrammyError &&
        Number.isInteger(error.error_code) &&
        error.error_code >= 100 &&
        error.error_code <= 599
          ? error.error_code
          : undefined;
      const temporary =
        error instanceof HttpError ||
        code === 429 ||
        (code !== undefined && code >= 500 && code <= 599);
      if (!temporary || retry >= 7)
        throw new TelegramFailure(
          code === 409
            ? "409 polling conflict or webhook active"
            : code === 401 || code === 403 || code === 404
              ? "invalid credentials"
              : code === undefined
                ? "transport failure"
                : String(code),
        );
      const retryAfter =
        error instanceof GrammyError && code === 429
          ? error.parameters.retry_after
          : undefined;
      if (
        retryAfter !== undefined &&
        (!Number.isSafeInteger(retryAfter) ||
          retryAfter < 0 ||
          retryAfter > 3600)
      )
        throw new TelegramFailure("invalid or excessive retry_after");
      const delay =
        Math.min(30000, 500 * 2 ** retry) * (0.5 + Math.random() * 0.5);
      log(`telegram retry code=${code ?? "network"} attempt=${retry + 1}`);
      await wait(Math.max(delay, (retryAfter ?? 0) * 1000), signal);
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
