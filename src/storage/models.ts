import { z } from "zod";

const id = z.string().min(1);
const uint = z.int().nonnegative();
const nullableId = id.nullable();
const json = z.json();
const jsonObject = z.record(z.string(), json);
const jsonText = z
  .string()
  .transform((value): unknown => JSON.parse(value))
  .pipe(json);
const jsonObjectText = z
  .string()
  .transform((value): unknown => JSON.parse(value))
  .pipe(jsonObject);
const bool = z
  .union([z.literal(0), z.literal(1)])
  .transform((value) => value === 1);

export const conversationIdentity = z
  .object({
    bot_id: id,
    mode: z.enum(["ordinary", "business", "inline"]),
    connection_id: z.string(),
    scope_id: id,
  })
  .refine((v) =>
    v.mode === "business" ? v.connection_id.length > 0 : v.connection_id === "",
  );
export type ConversationIdentity = z.infer<typeof conversationIdentity>;
export const conversationRow = conversationIdentity.safeExtend({
  id,
  state: z.enum(["idle", "active", "winding_down", "closed"]),
  generation: uint,
  manual_until: uint.nullable(),
  updated_at: uint,
});
export type Conversation = z.infer<typeof conversationRow>;

export const messageInput = z.object({
  conversation_id: id,
  role: z.enum(["user", "assistant", "system", "tool"]),
  source_update_id: nullableId,
  source_message_id: nullableId,
  content: z.string(),
  created_at: uint,
  turn_id: id,
});
export const messageRow = messageInput.extend({ id: uint });
export type MessageInput = z.infer<typeof messageInput>;

export const updateInput = z.object({
  bot_id: id,
  update_id: z.string().regex(/^(0|[1-9]\d*)$/),
  received_at: uint,
  type: id,
  disposition: id,
});
export type UpdateInput = z.infer<typeof updateInput>;
export const cursorRow = z.object({
  epoch: uint,
  bot_id: id,
  last_committed_offset: z.string().regex(/^(0|[1-9]\d*)$/),
  updated_at: uint,
});

export const jobInput = z.object({
  id,
  conversation_id: id,
  generation: uint,
  type: id,
  payload: json,
  status: z.enum([
    "queued",
    "running",
    "ready",
    "sending",
    "sent",
    "uncertain",
    "cancelled",
    "dead",
  ]),
  attempt: uint,
  not_before: uint,
  lease_until: uint.nullable(),
  idempotency_key: id,
  error_code: z.string().nullable(),
  created_at: uint,
  updated_at: uint,
});
export type Job = z.infer<typeof jobInput>;
export const jobRow = jobInput.extend({ payload: jsonText });

export const outboxInput = z.object({
  id,
  job_id: id,
  part: uint,
  destination: conversationIdentity,
  content: z.string(),
  state: z.enum(["pending", "sending", "sent", "cancelled", "uncertain"]),
  attempts: uint,
  telegram_message_id: nullableId,
  sent_at: uint.nullable(),
  generation: uint,
});
export type Outbox = z.infer<typeof outboxInput>;
export const outboxRow = outboxInput.extend({
  destination: jsonText.pipe(conversationIdentity),
});

const toolPolicy = z.strictObject({
  tavily: z.boolean(),
  wikipedia: z.boolean(),
  deepl: z.boolean(),
});
export const settingsInput = z.object({
  conversation_id: id,
  allow_auto: z.boolean(),
  tool_policy: toolPolicy,
  owner_pause: z.boolean(),
  style: json,
  retention: json,
});
export type Settings = z.infer<typeof settingsInput>;
export const settingsRow = settingsInput.extend({
  allow_auto: bool,
  owner_pause: bool,
  tool_policy: jsonObjectText.pipe(toolPolicy),
  style: jsonText,
  retention: jsonText,
});
