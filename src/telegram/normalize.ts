import { createHash } from "node:crypto";
import type { Update } from "grammy/types";
import { z as zod } from "zod";
import type { StoredEvent } from "../interactions.ts";
import type { AdminHandler, ConversationIdentity, UpdateInput } from "../storage/index.ts";
import type { AdminResponse } from "./commands.ts";
import { type AudioInput, mediaSchema, parseCommand } from "./commands.ts";
import type { ModeEvent } from "./events.ts";
import { routeAdmin } from "./settings-menu.ts";

const positive = zod.int().positive();
const updateId = zod
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
const envelope = zod.looseObject({ update_id: updateId });
const connection = zod.string().min(1);
const user = zod.object({
  id: positive,
  is_bot: zod.boolean(),
  first_name: zod.string().optional(),
  last_name: zod.string().optional(),
});
const message = zod.object({
  message_id: positive,
  chat: zod.object({
    id: zod.int().refine((chatId) => chatId !== 0),
    type: zod.enum(["private", "group", "supergroup", "channel"]),
  }),
  from: user,
  text: zod.string().optional(),
  date: zod
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
    .optional(),
  sender_business_bot: user.optional(),
  photo: zod.unknown().optional(),
  voice: zod.unknown().optional(),
  audio: zod.unknown().optional(),
  document: zod.unknown().optional(),
  reply_to_message: zod.unknown().optional(),
  business_connection_id: connection.optional(),
  sender_chat: zod.unknown().optional(),
  entities: zod
    .array(
      zod.object({
        type: zod.string(),
        offset: zod.int().nonnegative(),
        length: zod.int().positive().optional(),
      }),
    )
    .optional(),
});
const replySchema = zod.object({
  message_id: positive,
  chat: zod.object({ id: positive, type: zod.literal("private") }),
  from: user,
  voice: mediaSchema.optional(),
  audio: mediaSchema.optional(),
  business_connection_id: connection.optional(),
});
const connectionSchema = zod.object({
  id: connection,
  user,
  is_enabled: zod.boolean(),
  rights: zod.record(zod.string(), zod.boolean()).optional(),
});
const inlineQuery = zod.object({
  id: connection,
  from: user,
  query: zod.string().max(256),
});
const chosen = zod.object({
  result_id: connection.max(64),
  from: user,
  query: zod.string().max(256),
  inline_message_id: connection,
});
const callback = zod.object({
  id: connection,
  from: user,
  data: zod.string().optional(),
  inline_message_id: connection.optional(),
  message: zod
    .object({
      message_id: positive,
      chat: zod.object({ id: zod.int(), type: zod.string() }),
      from: user.optional(),
      business_connection_id: connection.optional(),
    })
    .optional(),
});
const deleted = zod.object({
  business_connection_id: connection,
  chat: zod.object({ id: positive, type: zod.literal("private") }),
  message_ids: zod.array(positive).min(1),
});
function isOwner(sender: zod.infer<typeof user>, ownerId: string) {
  return !sender.is_bot && String(sender.id) === ownerId;
}
export const botIdentity = zod.object({
  id: positive,
  is_bot: zod.literal(true),
  first_name: zod.string().min(1),
  username: zod.string().min(1),
});
export const allowedUpdates = [
  "message",
  "callback_query",
  "inline_query",
  "chosen_inline_result",
  "business_connection",
  "business_message",
  "edited_business_message",
  "deleted_business_messages",
] satisfies (keyof Update)[];

type NormalizedUpdate = {
  update: UpdateInput;
  jobs: never[];
  effect?: StoredEvent;
  administer?: AdminHandler<AdminResponse>;
  normalized?: {
    identity: ConversationIdentity;
    messageId: string;
    senderId: string;
    chatId: string;
    content: string | undefined;
  };
  incoming?: {
    identity: ConversationIdentity;
    messageId: string;
    content: string;
  };
};
export function normalizeBatch(
  raw: unknown,
  botId: string,
  ownerId: string,
  now: number,
  username = "",
): NormalizedUpdate[] {
  const batch = zod.array(envelope).max(100).safeParse(raw);
  if (!batch.success) {
    throw new Error("Invalid Telegram update batch");
  }

  let previous = -1;

  return batch.data.map((item): NormalizedUpdate => {
    if (item.update_id < previous) {
      throw new Error("Unordered Telegram update batch");
    }
    previous = item.update_id;

    const keys = Object.keys(item).filter((key) => key !== "update_id");
    const kind = allowedUpdates.find((key) => key === keys[0]);
    const type = keys.length === 1 && kind ? kind : "unknown";
    const update: UpdateInput = {
      bot_id: botId,
      update_id: String(item.update_id),
      received_at: now,
      type,
      disposition: "unsupported",
    };

    function event(effect: ModeEvent): NormalizedUpdate {
      const accepted: NormalizedUpdate = {
        update: { ...update, disposition: "accepted" },
        jobs: [],
      };
      if (
        effect.kind === "command" ||
        effect.kind === "audio" ||
        effect.kind === "ordinary_callback"
      ) {
        accepted.administer = (store, botId, now, actions, policy) => {
          routeAdmin(store, effect, botId, now, actions, policy);
        };
      } else {
        accepted.effect = effect;
      }

      return accepted;
    }

    const invalid = { update: { ...update, disposition: "invalid" }, jobs: [] };
    const denied = { update: { ...update, disposition: "denied" }, jobs: [] };
    if (type === "business_connection") {
      const parsedEvent = connectionSchema.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      if (!isOwner(parsedEvent.data.user, ownerId)) {
        return denied;
      }
      return event({
        kind: "connection",
        ownerId,
        connection: {
          connectionId: parsedEvent.data.id,
          ownerId,
          enabled: parsedEvent.data.is_enabled,
          rights: parsedEvent.data.rights ?? {},
        },
      });
    }
    if (type === "deleted_business_messages") {
      const parsedEvent = deleted.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      return event({
        kind: "delete",
        ownerId,
        identity: {
          bot_id: botId,
          mode: "business",
          connection_id: parsedEvent.data.business_connection_id,
          scope_id: String(parsedEvent.data.chat.id),
        },
        messageIds: parsedEvent.data.message_ids.map(String),
      });
    }
    if (type === "inline_query") {
      const parsedEvent = inlineQuery.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      const authorized = isOwner(parsedEvent.data.from, ownerId);
      const resultId = createHash("sha256")
        .update(JSON.stringify([botId, ownerId, parsedEvent.data.id, parsedEvent.data.query]))
        .digest("hex")
        .slice(0, 48);
      return event({
        kind: "inline_query",
        ownerId,
        queryId: parsedEvent.data.id,
        query: authorized ? parsedEvent.data.query : "",
        authorized,
        resultId,
      });
    }
    if (type === "chosen_inline_result") {
      const parsedEvent = chosen.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      if (!isOwner(parsedEvent.data.from, ownerId)) {
        return denied;
      }
      return event({
        kind: "inline_selection",
        ownerId,
        resultId: parsedEvent.data.result_id,
        query: parsedEvent.data.query,
        inlineId: parsedEvent.data.inline_message_id,
      });
    }
    if (type === "callback_query") {
      const parsedEvent = callback.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      const data = parsedEvent.data.data ?? "";
      const validSize =
        Buffer.byteLength(data, "utf8") >= 1 && Buffer.byteLength(data, "utf8") <= 64;
      if (parsedEvent.data.message && !parsedEvent.data.inline_message_id) {
        const telegramMessage = parsedEvent.data.message;
        const authorized =
          isOwner(parsedEvent.data.from, ownerId) &&
          telegramMessage.chat.type === "private" &&
          String(telegramMessage.chat.id) === ownerId &&
          telegramMessage.from?.is_bot === true &&
          String(telegramMessage.from.id) === botId &&
          !telegramMessage.business_connection_id;
        return event({
          kind: "ordinary_callback",
          ownerId,
          callbackId: parsedEvent.data.id,
          chatId: String(telegramMessage.chat.id),
          messageId: String(telegramMessage.message_id),
          data: validSize ? data : "",
          authorized: authorized && validSize,
        });
      }
      if (!parsedEvent.data.inline_message_id || parsedEvent.data.message) {
        return event({
          kind: "ordinary_callback",
          ownerId,
          callbackId: parsedEvent.data.id,
          chatId: "",
          messageId: "",
          data: "",
          authorized: false,
        });
      }
      return event({
        kind: "callback",
        ownerId: isOwner(parsedEvent.data.from, ownerId) ? ownerId : "",
        callbackId: parsedEvent.data.id,
        resultId: validSize && /^[a-f0-9]{48}$/.test(data) ? data : "",
        inlineId: parsedEvent.data.inline_message_id,
      });
    }
    if (type !== "message" && type !== "business_message" && type !== "edited_business_message") {
      return { update, jobs: [] };
    }
    const parsed = message.safeParse(item[type]);
    if (!parsed.success) {
      return { update: { ...update, disposition: "invalid" }, jobs: [] };
    }
    const telegramMessage = parsed.data;
    const mode = type === "message" ? "ordinary" : "business";
    if (mode === "business" && !telegramMessage.business_connection_id) {
      return { update: { ...update, disposition: "invalid" }, jobs: [] };
    }
    const identity: ConversationIdentity = {
      bot_id: botId,
      mode,
      connection_id: mode === "business" ? (telegramMessage.business_connection_id ?? "") : "",
      scope_id: String(telegramMessage.chat.id),
    };
    const normalized = {
      identity,
      messageId: String(telegramMessage.message_id),
      senderId: String(telegramMessage.from.id),
      chatId: String(telegramMessage.chat.id),
      content: telegramMessage.text,
    };
    const media =
      telegramMessage.photo !== undefined ||
      telegramMessage.voice !== undefined ||
      telegramMessage.audio !== undefined ||
      telegramMessage.document !== undefined;
    if (mode === "business") {
      if (
        telegramMessage.chat.type !== "private" ||
        telegramMessage.chat.id <= 0 ||
        telegramMessage.sender_chat !== undefined ||
        telegramMessage.date === undefined
      ) {
        return { update, jobs: [], normalized };
      }

      let direction: "incoming" | "manual" | "bot" = "incoming";
      if (telegramMessage.sender_business_bot !== undefined || telegramMessage.from.is_bot) {
        direction = "bot";
      } else if (normalized.senderId === ownerId) {
        direction = "manual";
      }

      if (direction === "incoming" && telegramMessage.chat.id !== telegramMessage.from.id) {
        return denied;
      }
      return {
        ...event({
          kind: "business",
          identity,
          ownerId,
          senderId: normalized.senderId,
          messageId: normalized.messageId,
          content:
            media ||
            (telegramMessage.text &&
              parseCommand(telegramMessage.text, username, telegramMessage.entities))
              ? undefined
              : telegramMessage.text,
          date: telegramMessage.date * 1000,
          direction,
          edited: type === "edited_business_message",
          ...(telegramMessage.from.first_name
            ? {
                displayName: [telegramMessage.from.first_name, telegramMessage.from.last_name]
                  .filter(Boolean)
                  .join(" ")
                  .slice(0, 100),
              }
            : {}),
        }),
        normalized,
      };
    }
    if (
      telegramMessage.from.is_bot ||
      normalized.senderId === botId ||
      normalized.senderId !== ownerId ||
      telegramMessage.chat.type !== "private" ||
      telegramMessage.chat.id !== telegramMessage.from.id ||
      telegramMessage.sender_chat !== undefined ||
      telegramMessage.business_connection_id !== undefined
    ) {
      return { update: { ...update, disposition: "denied" }, jobs: [] };
    }
    const audioInput = (source: {
      voice?: unknown;
      audio?: unknown;
      message_id: number;
    }): AudioInput | undefined => {
      const kind =
        source.voice !== undefined ? "voice" : source.audio !== undefined ? "audio" : undefined;
      if (!kind) {
        return undefined;
      }
      const parsedEvent = mediaSchema.safeParse(source[kind]);
      return parsedEvent.success
        ? { ...parsedEvent.data, kind, messageId: String(source.message_id) }
        : undefined;
    };

    const command = telegramMessage.text
      ? parseCommand(telegramMessage.text, username, telegramMessage.entities)
      : undefined;
    if (command) {
      const reply = replySchema.safeParse(telegramMessage.reply_to_message).data;
      const audio =
        reply &&
        String(reply.chat.id) === ownerId &&
        isOwner(reply.from, ownerId) &&
        !reply.business_connection_id
          ? audioInput(reply)
          : undefined;
      return {
        ...event({
          kind: "command",
          ownerId,
          messageId: normalized.messageId,
          command,
          ...(audio ? { audio } : {}),
        }),
        update: { ...update, disposition: "command" },
      };
    }
    if (
      telegramMessage.text?.trimStart().startsWith("/") &&
      telegramMessage.entities?.some(
        (entity) => entity.type === "bot_command" && entity.offset === 0,
      )
    ) {
      return { update: { ...update, disposition: "command" }, jobs: [] };
    }

    const audio = audioInput(telegramMessage);
    if (audio) {
      return event({ kind: "audio", ownerId, audio });
    }
    if (media || !telegramMessage.text?.trim()) {
      return { update, jobs: [] };
    }
    return {
      update: { ...update, disposition: "accepted" },
      jobs: [],
      normalized,
      incoming: { identity, messageId: normalized.messageId, content: telegramMessage.text },
    };
  });
}
