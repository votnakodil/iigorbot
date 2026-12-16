import { z as zod } from "zod";
import { CONVERSATION_MODE, CONVERSATION_STATE, JOB_STATUS, MESSAGE_ROLE, OUTBOX_STATE, RESULT, TOOL } from "../constants.ts";

const id = zod.string().min(1);
const uint = zod.int().nonnegative();
const nullableId = id.nullable();
const json = zod.json();
const jsonObject = zod.record(zod.string(), json);
const parsedJson = zod.string().transform((value): unknown => JSON.parse(value));
const jsonText = parsedJson.pipe(json);
const jsonObjectText = parsedJson.pipe(jsonObject);
const bool = zod.union([zod.literal(0), zod.literal(1)]).transform((value) => value === 1);

export const conversationIdentity = zod
  .object({
    bot_id: id,
    mode: zod.enum(CONVERSATION_MODE),
    connection_id: zod.string(),
    scope_id: id,
  })
  .refine((identity) => (identity.mode === CONVERSATION_MODE.BUSINESS ? identity.connection_id.length > 0 : identity.connection_id === ""));
export type ConversationIdentity = zod.infer<typeof conversationIdentity>;

export const conversationRow = conversationIdentity.safeExtend({
  id,
  state: zod.enum(CONVERSATION_STATE),
  generation: uint,
  manual_until: uint.nullable(),
  updated_at: uint,
});
export type Conversation = zod.infer<typeof conversationRow>;

export const messageInput = zod.object({
  conversation_id: id,
  role: zod.enum(MESSAGE_ROLE),
  source_update_id: nullableId,
  source_message_id: nullableId,
  content: zod.string(),
  created_at: uint,
  turn_id: id,
});
export const messageRow = messageInput.extend({ id: uint });
export type MessageInput = zod.infer<typeof messageInput>;

export const updateInput = zod.object({
  bot_id: id,
  update_id: zod.string().regex(/^(0|[1-9]\d*)$/),
  received_at: uint,
  type: id,
  disposition: id,
});
export type UpdateInput = zod.infer<typeof updateInput>;

export const cursorRow = zod.object({
  epoch: uint,
  bot_id: id,
  last_committed_offset: zod.string().regex(/^(0|[1-9]\d*)$/),
  updated_at: uint,
});

export const jobInput = zod.object({
  id,
  conversation_id: id,
  generation: uint,
  type: id,
  payload: json,
  status: zod.enum(JOB_STATUS),
  attempt: uint,
  not_before: uint,
  lease_until: uint.nullable(),
  idempotency_key: id,
  error_code: zod.string().nullable(),
  created_at: uint,
  updated_at: uint,
});
export type Job = zod.infer<typeof jobInput>;
export const jobRow = jobInput.extend({
  payload: jsonText,
  outcome: zod
    .enum(RESULT)
    .nullable()
    .transform((value) => value ?? undefined),
});

export const outboxInput = zod.object({
  id,
  job_id: id,
  part: uint,
  destination: conversationIdentity.safeExtend({ inlineId: id.optional(), reactionTo: id.optional() }),
  content: zod.string(),
  state: zod.enum(OUTBOX_STATE),
  attempts: uint,
  telegram_message_id: nullableId,
  sent_at: uint.nullable(),
  generation: uint,
});
export type Outbox = zod.infer<typeof outboxInput>;
export const outboxRow = outboxInput.extend({
  destination: parsedJson.pipe(outboxInput.shape.destination),
});

const toolPolicy = zod.strictObject({
  [TOOL.TAVILY]: zod.boolean(),
  [TOOL.WIKIPEDIA]: zod.boolean(),
  [TOOL.DEEPL]: zod.boolean(),
});
export const settingsInput = zod.object({
  conversation_id: id,
  allow_auto: zod.boolean(),
  tool_policy: toolPolicy,
  owner_pause: zod.boolean(),
  style: json,
  retention: json,
});
export type Settings = zod.infer<typeof settingsInput>;
export const settingsRow = settingsInput.extend({
  allow_auto: bool,
  owner_pause: bool,
  tool_policy: jsonObjectText.pipe(toolPolicy),
  style: jsonText,
  retention: jsonText,
});
