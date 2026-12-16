import { createHash } from "node:crypto";
import type { Update } from "grammy/types";
import { z as zod } from "zod";
import { CONVERSATION_MODE, EVENT, MESSAGE_DIRECTION, type MessageDirection, SECOND_MS, UPDATE_DISPOSITION } from "../constants.ts";
import type { StoredEvent } from "../interactions.ts";
import type { AdminHandler, ConversationIdentity, UpdateInput } from "../storage/index.ts";
import { type AdminResponse, type AudioInput, mediaSchema, parseCommand } from "./commands.ts";
import { CALLBACK_MAX_BYTES, COMMAND_ENTITY, POLL_LIMIT, PRIVATE_CHAT } from "./constants.ts";
import type { ModeEvent } from "./events.ts";
import { routeAdmin } from "./settings-menu.ts";

const INLINE_RESULT_LENGTH = 48;
const INLINE_RESULT_PATTERN = new RegExp(`^[a-f0-9]{${INLINE_RESULT_LENGTH}}$`);
const QUERY_MAX_LENGTH = 256;
const RESULT_ID_MAX_LENGTH = 64;
const DISPLAY_NAME_MAX_LENGTH = 100;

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
    type: zod.enum([PRIVATE_CHAT, "group", "supergroup", "channel"]),
  }),
  from: user,
  text: zod.string().optional(),
  date: zod
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / SECOND_MS))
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
  chat: zod.object({ id: positive, type: zod.literal(PRIVATE_CHAT) }),
  from: user,
  voice: mediaSchema.optional(),
  audio: mediaSchema.optional(),
  business_connection_id: connection.optional(),
});
export const connectionSchema = zod.object({
  id: connection,
  user,
  is_enabled: zod.boolean(),
  rights: zod.record(zod.string(), zod.boolean()).optional(),
});
const inlineQuery = zod.object({
  id: connection,
  from: user,
  query: zod.string().max(QUERY_MAX_LENGTH),
});
const chosen = zod.object({
  result_id: connection.max(RESULT_ID_MAX_LENGTH),
  from: user,
  query: zod.string().max(QUERY_MAX_LENGTH),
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
  chat: zod.object({ id: positive, type: zod.literal(PRIVATE_CHAT) }),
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

const UPDATE = {
  MESSAGE: "message",
  CALLBACK: "callback_query",
  INLINE: "inline_query",
  SELECTION: "chosen_inline_result",
  CONNECTION: "business_connection",
  BUSINESS: "business_message",
  EDIT: "edited_business_message",
  DELETE: "deleted_business_messages",
} as const satisfies Record<string, keyof Update>;

export const ALLOWED_UPDATES = Object.values(UPDATE);

const batchSchema = zod.array(envelope).max(POLL_LIMIT);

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
    date?: number;
    identity: ConversationIdentity;
    messageId: string;
    content: string;
  };
};

function audioInput(source: { voice?: unknown; audio?: unknown; message_id: number }): AudioInput | undefined {
  if (source.voice === undefined && source.audio === undefined) {
    return undefined;
  }

  const kind = source.voice !== undefined ? "voice" : "audio";
  const parsedEvent = mediaSchema.safeParse(source[kind]);

  return parsedEvent.success ? { ...parsedEvent.data, kind, messageId: String(source.message_id) } : undefined;
}

export function normalizeBatch(raw: unknown, botId: string, ownerId: string, now: number, username = ""): NormalizedUpdate[] {
  const batch = batchSchema.safeParse(raw);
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
    const kind = ALLOWED_UPDATES.find((key) => key === keys[0]);
    const type = keys.length === 1 && kind ? kind : "unknown";
    const update: UpdateInput = {
      bot_id: botId,
      update_id: String(item.update_id),
      received_at: now,
      type,
      disposition: UPDATE_DISPOSITION.UNSUPPORTED,
    };

    function event(effect: ModeEvent): NormalizedUpdate {
      const accepted: NormalizedUpdate = {
        update: { ...update, disposition: UPDATE_DISPOSITION.ACCEPTED },
        jobs: [],
      };
      if (effect.kind === EVENT.COMMAND || effect.kind === EVENT.AUDIO || effect.kind === EVENT.ORDINARY_CALLBACK) {
        accepted.administer = (store, botId, now, actions, policy) => {
          routeAdmin(store, effect, botId, now, actions, policy);
        };
      } else {
        accepted.effect = effect;
      }

      return accepted;
    }

    const invalid = { update: { ...update, disposition: UPDATE_DISPOSITION.INVALID }, jobs: [] };
    const denied = { update: { ...update, disposition: UPDATE_DISPOSITION.DENIED }, jobs: [] };

    if (type === UPDATE.CONNECTION) {
      const parsedEvent = connectionSchema.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      if (!isOwner(parsedEvent.data.user, ownerId)) {
        return denied;
      }
      return event({
        kind: EVENT.CONNECTION,
        ownerId,
        connection: {
          connectionId: parsedEvent.data.id,
          ownerId,
          enabled: parsedEvent.data.is_enabled,
          rights: parsedEvent.data.rights ?? {},
        },
      });
    }

    if (type === UPDATE.DELETE) {
      const parsedEvent = deleted.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      return event({
        kind: EVENT.DELETE,
        ownerId,
        identity: {
          bot_id: botId,
          mode: CONVERSATION_MODE.BUSINESS,
          connection_id: parsedEvent.data.business_connection_id,
          scope_id: String(parsedEvent.data.chat.id),
        },
        messageIds: parsedEvent.data.message_ids.map(String),
      });
    }

    if (type === UPDATE.INLINE) {
      const parsedEvent = inlineQuery.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      const authorized = isOwner(parsedEvent.data.from, ownerId);
      const resultId = createHash("sha256")
        .update(JSON.stringify([botId, ownerId, parsedEvent.data.id, parsedEvent.data.query]))
        .digest("hex")
        .slice(0, INLINE_RESULT_LENGTH);
      return event({
        kind: EVENT.INLINE_QUERY,
        ownerId,
        queryId: parsedEvent.data.id,
        query: authorized ? parsedEvent.data.query : "",
        authorized,
        resultId,
      });
    }

    if (type === UPDATE.SELECTION) {
      const parsedEvent = chosen.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      if (!isOwner(parsedEvent.data.from, ownerId)) {
        return denied;
      }
      return event({
        kind: EVENT.INLINE_SELECTION,
        ownerId,
        resultId: parsedEvent.data.result_id,
        query: parsedEvent.data.query,
        inlineId: parsedEvent.data.inline_message_id,
      });
    }

    if (type === UPDATE.CALLBACK) {
      const parsedEvent = callback.safeParse(item[type]);
      if (!parsedEvent.success) {
        return invalid;
      }
      const data = parsedEvent.data.data ?? "";
      const bytes = Buffer.byteLength(data, "utf8");
      const validSize = bytes > 0 && bytes <= CALLBACK_MAX_BYTES;
      if (parsedEvent.data.message && !parsedEvent.data.inline_message_id) {
        const telegramMessage = parsedEvent.data.message;
        const authorized =
          isOwner(parsedEvent.data.from, ownerId) &&
          telegramMessage.chat.type === PRIVATE_CHAT &&
          String(telegramMessage.chat.id) === ownerId &&
          telegramMessage.from?.is_bot === true &&
          String(telegramMessage.from.id) === botId &&
          !telegramMessage.business_connection_id;
        return event({
          kind: EVENT.ORDINARY_CALLBACK,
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
          kind: EVENT.ORDINARY_CALLBACK,
          ownerId,
          callbackId: parsedEvent.data.id,
          chatId: "",
          messageId: "",
          data: "",
          authorized: false,
        });
      }
      return event({
        kind: EVENT.CALLBACK,
        ownerId: isOwner(parsedEvent.data.from, ownerId) ? ownerId : "",
        callbackId: parsedEvent.data.id,
        resultId: validSize && INLINE_RESULT_PATTERN.test(data) ? data : "",
        inlineId: parsedEvent.data.inline_message_id,
      });
    }

    if (type !== UPDATE.MESSAGE && type !== UPDATE.BUSINESS && type !== UPDATE.EDIT) {
      return { update, jobs: [] };
    }

    const parsed = message.safeParse(item[type]);

    if (!parsed.success) {
      return { update: { ...update, disposition: UPDATE_DISPOSITION.INVALID }, jobs: [] };
    }

    const telegramMessage = parsed.data;
    const mode = type === UPDATE.MESSAGE ? CONVERSATION_MODE.ORDINARY : CONVERSATION_MODE.BUSINESS;
    if (mode === CONVERSATION_MODE.BUSINESS && !telegramMessage.business_connection_id) {
      return { update: { ...update, disposition: UPDATE_DISPOSITION.INVALID }, jobs: [] };
    }

    const identity: ConversationIdentity = {
      bot_id: botId,
      mode,
      connection_id: mode === CONVERSATION_MODE.BUSINESS ? (telegramMessage.business_connection_id ?? "") : "",
      scope_id: String(telegramMessage.chat.id),
    };
    const normalized = {
      identity,
      messageId: String(telegramMessage.message_id),
      senderId: String(telegramMessage.from.id),
      chatId: String(telegramMessage.chat.id),
      content: telegramMessage.text,
    };

    const { photo, voice, audio: audioFile, document, chat, from, text, entities } = telegramMessage;
    const media = photo !== undefined || voice !== undefined || audioFile !== undefined || document !== undefined;
    const privateChat = chat.type === PRIVATE_CHAT && telegramMessage.sender_chat === undefined;

    if (mode === CONVERSATION_MODE.BUSINESS) {
      if (!privateChat || chat.id <= 0 || telegramMessage.date === undefined) {
        return { update, jobs: [], normalized };
      }

      let direction: MessageDirection = MESSAGE_DIRECTION.INCOMING;
      if (telegramMessage.sender_business_bot !== undefined || telegramMessage.from.is_bot) {
        direction = MESSAGE_DIRECTION.BOT;
      } else if (normalized.senderId === ownerId) {
        direction = MESSAGE_DIRECTION.MANUAL;
      }

      if (direction === MESSAGE_DIRECTION.INCOMING && telegramMessage.chat.id !== telegramMessage.from.id) {
        return denied;
      }

      const command = !media && text && parseCommand(text, username, entities);
      const business: Extract<StoredEvent, { kind: typeof EVENT.BUSINESS }> = {
        kind: EVENT.BUSINESS,
        identity,
        ownerId,
        senderId: normalized.senderId,
        messageId: normalized.messageId,
        content: media || command ? undefined : text,
        date: telegramMessage.date * SECOND_MS,
        direction,
        edited: type === UPDATE.EDIT,
      };

      if (from.first_name) {
        const name = from.last_name ? `${from.first_name} ${from.last_name}` : from.first_name;
        business.displayName = name.slice(0, DISPLAY_NAME_MAX_LENGTH);
      }

      return { ...event(business), normalized };
    }

    const ownerMessage = !from.is_bot && normalized.senderId !== botId && normalized.senderId === ownerId;
    if (!ownerMessage || !privateChat || chat.id !== from.id || telegramMessage.business_connection_id !== undefined) {
      return denied;
    }

    const command = text ? parseCommand(text, username, entities) : undefined;
    if (command) {
      const reply = replySchema.safeParse(telegramMessage.reply_to_message).data;
      const ownerReply = reply && String(reply.chat.id) === ownerId && isOwner(reply.from, ownerId) && !reply.business_connection_id;
      const audio = ownerReply ? audioInput(reply) : undefined;

      return {
        ...event({
          kind: EVENT.COMMAND,
          ownerId,
          messageId: normalized.messageId,
          command,
          ...(audio ? { audio } : {}),
        }),
        update: { ...update, disposition: UPDATE_DISPOSITION.COMMAND },
      };
    }

    if (text?.trimStart().startsWith("/") && entities?.some((entity) => entity.type === COMMAND_ENTITY && entity.offset === 0)) {
      return { update: { ...update, disposition: UPDATE_DISPOSITION.COMMAND }, jobs: [] };
    }

    const audio = audioInput(telegramMessage);
    if (audio) {
      return event({ kind: EVENT.AUDIO, ownerId, audio });
    }
    if (media || !telegramMessage.text?.trim()) {
      return { update, jobs: [] };
    }
    return {
      update: { ...update, disposition: UPDATE_DISPOSITION.ACCEPTED },
      jobs: [],
      normalized,
      incoming: { ...(telegramMessage.date ? { date: telegramMessage.date * SECOND_MS } : {}), identity, messageId: normalized.messageId, content: telegramMessage.text },
    };
  });
}
