import { createHash } from "node:crypto";
import type { Update } from "grammy/types";
import { z as zod } from "zod";
import { CONVERSATION_MODE, EVENT, MESSAGE_DIRECTION, type MessageDirection, SECOND_MS, UPDATE_DISPOSITION } from "../constants.ts";
import type { Attachment, StoredEvent } from "../interactions.ts";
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
// The next polling offset must still fit in a safe integer.
const updateId = zod.int().nonnegative().lt(Number.MAX_SAFE_INTEGER);
const MAX_DATE_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / SECOND_MS);
const envelope = zod.looseObject({ update_id: updateId });
const connection = zod.string().min(1);
const user = zod.object({ id: positive, is_bot: zod.boolean(), first_name: zod.string().optional(), last_name: zod.string().optional() });
const message = zod.object({
  message_id: positive,
  chat: zod.object({ id: zod.int().refine((chatId) => chatId !== 0), type: zod.enum([PRIVATE_CHAT, "group", "supergroup", "channel"]) }),
  from: user,
  text: zod.string().optional(),
  date: positive.max(MAX_DATE_SECONDS).optional(),
  forward_origin: zod.unknown().optional(),
  sender_business_bot: user.optional(),
  caption: zod.string().optional(),
  media_group_id: zod.string().min(1).max(128).optional(),
  video: zod.unknown().optional(),
  video_note: zod.unknown().optional(),
  photo: zod.unknown().optional(),
  voice: zod.unknown().optional(),
  audio: zod.unknown().optional(),
  document: zod.unknown().optional(),
  reply_to_message: zod.unknown().optional(),
  business_connection_id: connection.optional(),
  sender_chat: zod.unknown().optional(),
  entities: zod.array(zod.object({ type: zod.string(), offset: zod.int().nonnegative(), length: positive.optional() })).optional(),
});
const privateChatSchema = zod.object({ id: positive, type: zod.literal(PRIVATE_CHAT) });
const replySchema = zod.object({
  message_id: positive,
  chat: privateChatSchema,
  from: user,
  voice: mediaSchema.optional(),
  audio: mediaSchema.optional(),
  business_connection_id: connection.optional(),
});
export const connectionSchema = zod.object({ id: connection, user, is_enabled: zod.boolean(), rights: zod.record(zod.string(), zod.boolean()).optional() });
const inlineQuery = zod.object({ id: connection, from: user, query: zod.string().max(QUERY_MAX_LENGTH) });
const chosen = zod.object({ result_id: connection.max(RESULT_ID_MAX_LENGTH), from: user, query: zod.string().max(QUERY_MAX_LENGTH), inline_message_id: connection });
const callback = zod.object({
  id: connection,
  from: user,
  data: zod.string().optional(),
  inline_message_id: connection.optional(),
  message: zod.object({ message_id: positive, chat: zod.object({ id: zod.int(), type: zod.string() }), from: user.optional(), business_connection_id: connection.optional() }).optional(),
});
const deleted = zod.object({ business_connection_id: connection, chat: privateChatSchema, message_ids: zod.array(positive).min(1) });

function isOwner(sender: zod.infer<typeof user>, ownerId: string) {
  return !sender.is_bot && String(sender.id) === ownerId;
}

export const botIdentity = zod.object({ id: positive, is_bot: zod.literal(true), first_name: zod.string().min(1), username: zod.string().min(1) });

const UPDATE = {
  MESSAGE: "message",
  OWNER_EDIT: "edited_message",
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

type Disposition = (typeof UPDATE_DISPOSITION)[keyof typeof UPDATE_DISPOSITION];

type NormalizedUpdate = {
  update: UpdateInput;
  jobs: never[];
  effect?: StoredEvent;
  administer?: AdminHandler<AdminResponse>;
  normalized?: { identity: ConversationIdentity; messageId: string; senderId: string; chatId: string; content: string | undefined };
  incoming?: { replyTarget?: string; media?: Attachment; date?: number; identity: ConversationIdentity; messageId: string; content: string };
};

function extractMedia(source: zod.infer<typeof message>): Attachment | undefined {
  for (const kind of ["photo", "video", "video_note", "voice", "audio", "document"] as const) {
    const value = source[kind];
    if (value === undefined) {
      continue;
    }
    const parsed =
      kind === "photo"
        ? zod
            .array(mediaSchema)
            .safeParse(value)
            .data?.filter((x) => (x.file_size ?? 0) <= 20_000_000)
            .at(-1)
        : mediaSchema.safeParse(value).data;
    if (parsed) {
      return { ...parsed, kind, album: source.media_group_id };
    }
  }
  return undefined;
}

function audioInput(source: { voice?: unknown; audio?: unknown; message_id: number }): AudioInput | undefined {
  if (source.voice === undefined && source.audio === undefined) {
    return undefined;
  }

  const kind = source.voice !== undefined ? "voice" : "audio";
  const media = mediaSchema.safeParse(source[kind]);

  return media.success ? { ...media.data, kind, messageId: String(source.message_id) } : undefined;
}

function normalizeCallback(input: zod.infer<typeof callback>, botId: string, ownerId: string): ModeEvent {
  const { data = "", message: source, inline_message_id: inlineId, id: callbackId, from } = input;
  const owner = isOwner(from, ownerId);
  const bytes = Buffer.byteLength(data, "utf8");
  const validSize = bytes > 0 && bytes <= CALLBACK_MAX_BYTES;
  if (source && !inlineId) {
    const privateOwnerChat = source.chat.type === PRIVATE_CHAT && String(source.chat.id) === ownerId;
    const sentByBot = source.from?.is_bot === true && String(source.from.id) === botId;
    const authorized = owner && privateOwnerChat && sentByBot && !source.business_connection_id;

    return {
      kind: EVENT.ORDINARY_CALLBACK,
      ownerId,
      callbackId,
      chatId: String(source.chat.id),
      messageId: String(source.message_id),
      data: validSize ? data : "",
      authorized: authorized && validSize,
    };
  }
  if (!inlineId || source) {
    return { kind: EVENT.ORDINARY_CALLBACK, ownerId, callbackId, chatId: "", messageId: "", data: "", authorized: false };
  }
  const resultId = validSize && INLINE_RESULT_PATTERN.test(data) ? data : "";
  return { kind: EVENT.CALLBACK, ownerId: owner ? ownerId : "", callbackId, resultId, inlineId };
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

    function classified(disposition: Disposition, normalized?: NormalizedUpdate["normalized"]): NormalizedUpdate {
      const update = { bot_id: botId, update_id: String(item.update_id), received_at: now, type, disposition };
      return normalized ? { update, jobs: [], normalized } : { update, jobs: [] };
    }

    function event(effect: ModeEvent): NormalizedUpdate {
      const accepted = classified(effect.kind === EVENT.COMMAND ? UPDATE_DISPOSITION.COMMAND : UPDATE_DISPOSITION.ACCEPTED);
      if (effect.kind === EVENT.COMMAND || effect.kind === EVENT.AUDIO || effect.kind === EVENT.ORDINARY_CALLBACK) {
        accepted.administer = (store, botId, now, actions, policy) => {
          routeAdmin(store, effect, botId, now, actions, policy);
        };
      } else {
        accepted.effect = effect;
      }

      return accepted;
    }

    if (type === UPDATE.CONNECTION) {
      const parsedEvent = connectionSchema.safeParse(item[type]);
      if (!parsedEvent.success) {
        return classified(UPDATE_DISPOSITION.INVALID);
      }
      const { id, user: account, is_enabled, rights } = parsedEvent.data;
      if (!isOwner(account, ownerId)) {
        return classified(UPDATE_DISPOSITION.DENIED);
      }
      return event({ kind: EVENT.CONNECTION, ownerId, connection: { connectionId: id, ownerId, enabled: is_enabled, rights: rights ?? {} } });
    }

    if (type === UPDATE.DELETE) {
      const parsedEvent = deleted.safeParse(item[type]);
      if (!parsedEvent.success) {
        return classified(UPDATE_DISPOSITION.INVALID);
      }
      const { business_connection_id, chat, message_ids } = parsedEvent.data;
      return event({
        kind: EVENT.DELETE,
        ownerId,
        identity: { bot_id: botId, mode: CONVERSATION_MODE.BUSINESS, connection_id: business_connection_id, scope_id: String(chat.id) },
        messageIds: message_ids.map(String),
      });
    }

    if (type === UPDATE.INLINE) {
      const parsedEvent = inlineQuery.safeParse(item[type]);
      if (!parsedEvent.success) {
        return classified(UPDATE_DISPOSITION.INVALID);
      }
      const { from, id, query } = parsedEvent.data;
      const authorized = isOwner(from, ownerId);
      const identity = JSON.stringify([botId, ownerId, id, query]);
      const resultId = createHash("sha256").update(identity).digest("hex").slice(0, INLINE_RESULT_LENGTH);

      return event({ kind: EVENT.INLINE_QUERY, ownerId, queryId: id, query: authorized ? query : "", authorized, resultId });
    }

    if (type === UPDATE.SELECTION) {
      const parsedEvent = chosen.safeParse(item[type]);
      if (!parsedEvent.success) {
        return classified(UPDATE_DISPOSITION.INVALID);
      }
      const { from, result_id, query, inline_message_id } = parsedEvent.data;
      if (!isOwner(from, ownerId)) {
        return classified(UPDATE_DISPOSITION.DENIED);
      }
      return event({ kind: EVENT.INLINE_SELECTION, ownerId, resultId: result_id, query, inlineId: inline_message_id });
    }

    if (type === UPDATE.CALLBACK) {
      const parsedEvent = callback.safeParse(item[type]);
      if (!parsedEvent.success) {
        return classified(UPDATE_DISPOSITION.INVALID);
      }
      return event(normalizeCallback(parsedEvent.data, botId, ownerId));
    }

    if (type !== UPDATE.MESSAGE && type !== UPDATE.OWNER_EDIT && type !== UPDATE.BUSINESS && type !== UPDATE.EDIT) {
      return classified(UPDATE_DISPOSITION.UNSUPPORTED);
    }

    const parsed = message.safeParse(item[type]);

    if (!parsed.success) {
      return classified(UPDATE_DISPOSITION.INVALID);
    }

    const telegramMessage = parsed.data;
    const mode = type === UPDATE.MESSAGE || type === UPDATE.OWNER_EDIT ? CONVERSATION_MODE.ORDINARY : CONVERSATION_MODE.BUSINESS;
    const connectionId = mode === CONVERSATION_MODE.BUSINESS ? telegramMessage.business_connection_id : "";
    if (connectionId === undefined) {
      return classified(UPDATE_DISPOSITION.INVALID);
    }

    const { photo, voice, audio: audioFile, document, chat, from, text, entities } = telegramMessage;
    const chatId = String(chat.id);
    const identity: ConversationIdentity = { bot_id: botId, mode, connection_id: connectionId, scope_id: chatId };
    const normalized = { identity, messageId: String(telegramMessage.message_id), senderId: String(from.id), chatId, content: text };
    const quoted = replySchema.safeParse(telegramMessage.reply_to_message).data;
    const target = quoted && quoted.chat.id === chat.id && (quoted.business_connection_id ?? "") === connectionId ? { replyTarget: String(quoted.message_id) } : {};
    const file = extractMedia(telegramMessage);
    const media = telegramMessage.video !== undefined || telegramMessage.video_note !== undefined || photo !== undefined || voice !== undefined || audioFile !== undefined || document !== undefined;
    const privateChat = chat.type === PRIVATE_CHAT && telegramMessage.sender_chat === undefined;

    if (mode === CONVERSATION_MODE.BUSINESS) {
      if (!privateChat || chat.id <= 0 || telegramMessage.date === undefined) {
        return classified(UPDATE_DISPOSITION.UNSUPPORTED, normalized);
      }

      let direction: MessageDirection = MESSAGE_DIRECTION.INCOMING;
      if (telegramMessage.sender_business_bot !== undefined || from.is_bot) {
        direction = MESSAGE_DIRECTION.BOT;
      } else if (normalized.senderId === ownerId) {
        direction = MESSAGE_DIRECTION.MANUAL;
      }

      if (direction === MESSAGE_DIRECTION.INCOMING && chat.id !== from.id) {
        return classified(UPDATE_DISPOSITION.DENIED);
      }

      const command = !media && text && parseCommand(text, username, entities);
      const content = file ? (telegramMessage.caption ?? "") : media || command ? undefined : text;
      const business: Extract<StoredEvent, { kind: typeof EVENT.BUSINESS }> = {
        kind: EVENT.BUSINESS,
        identity,
        ownerId,
        senderId: normalized.senderId,
        messageId: normalized.messageId,
        content: telegramMessage.forward_origin && content !== undefined ? `↪ ${content}` : content,
        ...(file ? { media: file } : {}),
        date: telegramMessage.date * SECOND_MS,
        direction,
        ...target,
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
      return classified(UPDATE_DISPOSITION.DENIED);
    }

    if (type === UPDATE.OWNER_EDIT) {
      return event({ kind: EVENT.OWNER_EDIT, ownerId, identity, messageId: normalized.messageId });
    }
    const command = text ? parseCommand(text, username, entities) : undefined;
    if (command) {
      const reply = replySchema.safeParse(telegramMessage.reply_to_message).data;
      const ownerReply = reply && String(reply.chat.id) === ownerId && isOwner(reply.from, ownerId) && !reply.business_connection_id;
      const audio = ownerReply ? audioInput(reply) : undefined;

      return event({ kind: EVENT.COMMAND, ownerId, messageId: normalized.messageId, command, ...(audio ? { audio } : {}) });
    }

    if (text?.trimStart().startsWith("/") && entities?.some((entity) => entity.type === COMMAND_ENTITY && entity.offset === 0)) {
      return classified(UPDATE_DISPOSITION.COMMAND);
    }

    const audio = audioInput(telegramMessage);
    if (file) {
      const accepted = audio ? event({ kind: EVENT.AUDIO, ownerId, audio }) : classified(UPDATE_DISPOSITION.ACCEPTED, normalized);
      accepted.incoming = {
        identity,
        messageId: normalized.messageId,
        content: telegramMessage.caption ?? "",
        media: file,
        ...(telegramMessage.date ? { date: telegramMessage.date * SECOND_MS } : {}),
      };
      return accepted;
    }
    if (media || !text?.trim()) {
      return classified(UPDATE_DISPOSITION.UNSUPPORTED);
    }
    const accepted = classified(UPDATE_DISPOSITION.ACCEPTED, normalized);
    const date = telegramMessage.date ? { date: telegramMessage.date * SECOND_MS } : {};
    accepted.incoming = { ...target, ...date, identity, messageId: normalized.messageId, content: text };
    return accepted;
  });
}
