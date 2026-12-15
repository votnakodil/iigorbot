import { createHash } from "node:crypto";
import type { Update } from "grammy/types";
import { z } from "zod";
import type { ConversationIdentity, UpdateInput } from "../storage/index.ts";
import type { ModeEvent } from "./events.ts";

const positive = z.int().positive();
const updateId = z
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
const envelope = z.looseObject({ update_id: updateId });
const connection = z.string().min(1);
const user = z.object({ id: positive, is_bot: z.boolean() });
const message = z.object({
  message_id: positive,
  chat: z.object({
    id: z.int().refine((v) => v !== 0),
    type: z.enum(["private", "group", "supergroup", "channel"]),
  }),
  from: user,
  text: z.string().optional(),
  date: z
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
    .optional(),
  sender_business_bot: user.optional(),
  photo: z.unknown().optional(),
  voice: z.unknown().optional(),
  audio: z.unknown().optional(),
  document: z.unknown().optional(),
  business_connection_id: connection.optional(),
  sender_chat: z.unknown().optional(),
  entities: z
    .array(z.object({ type: z.string(), offset: z.int().nonnegative() }))
    .optional(),
});
const connectionSchema = z.object({
  id: connection,
  user,
  is_enabled: z.boolean(),
  rights: z.record(z.string(), z.boolean()).optional(),
});
const inlineQuery = z.object({
  id: connection,
  from: user,
  query: z.string().max(256),
});
const chosen = z.object({
  result_id: connection.max(64),
  from: user,
  query: z.string().max(256),
  inline_message_id: connection,
});
const callback = z.object({
  id: connection,
  from: user,
  data: z.string().max(64),
  inline_message_id: connection,
});
const deleted = z.object({
  business_connection_id: connection,
  chat: z.object({ id: positive, type: z.literal("private") }),
  message_ids: z.array(positive).min(1),
});
function isOwner(u: z.infer<typeof user>, ownerId: string) {
  return !u.is_bot && String(u.id) === ownerId;
}
export const botIdentity = z.object({
  id: positive,
  is_bot: z.literal(true),
  first_name: z.string().min(1),
  username: z.string().min(1),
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
  effect?: ModeEvent;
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
): NormalizedUpdate[] {
  const batch = z.array(envelope).max(100).safeParse(raw);
  if (!batch.success) throw new Error("Invalid Telegram update batch");
  let previous = -1;
  return batch.data.map((item): NormalizedUpdate => {
    if (item.update_id < previous)
      throw new Error("Unordered Telegram update batch");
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
    const event = (effect: ModeEvent) => ({
      update: { ...update, disposition: "accepted" },
      jobs: [],
      effect,
    });
    const invalid = { update: { ...update, disposition: "invalid" }, jobs: [] };
    const denied = { update: { ...update, disposition: "denied" }, jobs: [] };
    if (type === "business_connection") {
      const p = connectionSchema.safeParse(item[type]);
      if (!p.success) return invalid;
      if (!isOwner(p.data.user, ownerId)) return denied;
      return event({
        kind: "connection",
        ownerId,
        connection: {
          connectionId: p.data.id,
          ownerId,
          enabled: p.data.is_enabled,
          rights: p.data.rights ?? {},
        },
      });
    }
    if (type === "deleted_business_messages") {
      const p = deleted.safeParse(item[type]);
      if (!p.success) return invalid;
      return event({
        kind: "delete",
        ownerId,
        identity: {
          bot_id: botId,
          mode: "business",
          connection_id: p.data.business_connection_id,
          scope_id: String(p.data.chat.id),
        },
        messageIds: p.data.message_ids.map(String),
      });
    }
    if (type === "inline_query") {
      const p = inlineQuery.safeParse(item[type]);
      if (!p.success) return invalid;
      const authorized = isOwner(p.data.from, ownerId);
      const resultId = createHash("sha256")
        .update(JSON.stringify([botId, ownerId, p.data.id, p.data.query]))
        .digest("hex")
        .slice(0, 48);
      return event({
        kind: "inline_query",
        ownerId,
        queryId: p.data.id,
        query: authorized ? p.data.query : "",
        authorized,
        resultId,
      });
    }
    if (type === "chosen_inline_result") {
      const p = chosen.safeParse(item[type]);
      if (!p.success) return invalid;
      if (!isOwner(p.data.from, ownerId)) return denied;
      return event({
        kind: "inline_selection",
        ownerId,
        resultId: p.data.result_id,
        query: p.data.query,
        inlineId: p.data.inline_message_id,
      });
    }
    if (type === "callback_query") {
      const p = callback.safeParse(item[type]);
      if (!p.success) return invalid;
      return event({
        kind: "callback",
        ownerId: isOwner(p.data.from, ownerId) ? ownerId : "",
        callbackId: p.data.id,
        resultId: /^[a-f0-9]{48}$/.test(p.data.data) ? p.data.data : "",
        inlineId: p.data.inline_message_id,
      });
    }
    if (
      type !== "message" &&
      type !== "business_message" &&
      type !== "edited_business_message"
    )
      return { update, jobs: [] };
    const parsed = message.safeParse(item[type]);
    if (!parsed.success)
      return { update: { ...update, disposition: "invalid" }, jobs: [] };
    const m = parsed.data;
    const mode = type === "message" ? "ordinary" : "business";
    if (mode === "business" && !m.business_connection_id)
      return { update: { ...update, disposition: "invalid" }, jobs: [] };
    const identity: ConversationIdentity = {
      bot_id: botId,
      mode,
      connection_id:
        mode === "business" ? (m.business_connection_id ?? "") : "",
      scope_id: String(m.chat.id),
    };
    const normalized = {
      identity,
      messageId: String(m.message_id),
      senderId: String(m.from.id),
      chatId: String(m.chat.id),
      content: m.text,
    };
    const media =
      m.photo !== undefined ||
      m.voice !== undefined ||
      m.audio !== undefined ||
      m.document !== undefined;
    if (mode === "business") {
      if (
        m.chat.type !== "private" ||
        m.chat.id <= 0 ||
        m.sender_chat !== undefined ||
        m.date === undefined
      )
        return { update, jobs: [], normalized };
      const direction =
        m.sender_business_bot !== undefined || m.from.is_bot
          ? "bot"
          : normalized.senderId === ownerId
            ? "manual"
            : "incoming";
      if (direction === "incoming" && m.chat.id !== m.from.id) return denied;
      return {
        ...event({
          kind: "business",
          identity,
          ownerId,
          senderId: normalized.senderId,
          messageId: normalized.messageId,
          content: media ? undefined : m.text,
          date: m.date * 1000,
          direction,
          edited: type === "edited_business_message",
        }),
        normalized,
      };
    }
    if (
      m.from.is_bot ||
      normalized.senderId === botId ||
      normalized.senderId !== ownerId ||
      m.chat.type !== "private" ||
      m.chat.id !== m.from.id ||
      m.sender_chat !== undefined ||
      m.business_connection_id !== undefined
    )
      return { update: { ...update, disposition: "denied" }, jobs: [] };
    if (media || !m.text?.trim()) return { update, jobs: [] };
    if (
      m.text.trimStart().startsWith("/") ||
      m.entities?.some((e) => e.type === "bot_command" && e.offset === 0)
    )
      return { update: { ...update, disposition: "command" }, jobs: [] };
    return {
      update: { ...update, disposition: "accepted" },
      jobs: [],
      normalized,
      incoming: { identity, messageId: normalized.messageId, content: m.text },
    };
  });
}
