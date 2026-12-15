import type { Update } from "grammy/types";
import { z } from "zod";
import type { ConversationIdentity, UpdateInput } from "../storage/index.ts";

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
  business_connection_id: connection.optional(),
  sender_chat: z.unknown().optional(),
  entities: z
    .array(z.object({ type: z.string(), offset: z.int().nonnegative() }))
    .optional(),
});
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

export function normalizeBatch(
  raw: unknown,
  botId: string,
  ownerId: string,
  now: number,
) {
  const batch = z.array(envelope).max(100).safeParse(raw);
  if (!batch.success) throw new Error("Invalid Telegram update batch");
  let previous = -1;
  return batch.data.map((item) => {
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
    if (mode !== "ordinary") return { update, jobs: [], normalized };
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
    if (!m.text?.trim()) return { update, jobs: [] };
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
