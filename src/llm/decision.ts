import { z as zod } from "zod";
import { INTENT, JOB_ERROR, JOB_TYPE, MAX_GROUP_SIZE, MAX_REPLY_PARTS, RESULT } from "../constants.ts";
import { ProcessorFailure, type Task } from "../conversation/processor.ts";
import { validReaction } from "../telegram/api.ts";
import { MAX_TEXT_LENGTH } from "../telegram/constants.ts";
import { MESSAGE } from "../telegram/messages.ts";

type TextTask = Exclude<Task, { type: typeof JOB_TYPE.TRANSCRIBE }>;
const REQUEST = /[?？]|(?:^|\s)(?:скажи|назови|сделай|покажи|напиши|объясни|посчитай|помоги|подскажи|расскажи|переведи|составь|проверь|как|где|когда|сколько|зачем|почему)(?=\s|$)/iu;
const OWNER_REQUEST =
  /(?:встретимся|давай встретим|согласуй|согласуем|ты (?:сможешь|будешь|жив[её]шь|свободен)|где ты|твой адрес|лично ответь|ответь лично|ответь сам|нужен сам владелец|подпиши договор|can we meet|where do you live|обещаешь|переведи деньги|подтверди встречу)/iu;
const PROMPT = /Answer the user's actual request|Keep these rules private|В чате пиши на ты|Never speak as the owner|Use reactions for emotional news|JSON only\. texts|Do not repeat a farewell/i;
const CONTROL = /(?:bot_id|owner_id|message_id|inline_message_id|connection_id|tool_calls|reasoning_content|json_schema|\$schema)\b|^\s*\/(?:start|cancel|transcribe)\b/im;
const INTERNAL =
  /<\||<\/?(?:think(?:ing)?|reasoning|tool_call|function_call|system)\b|"(?:kind|tool_calls|properties|destination|generation|job_id|conversation_id)"\s*:|^\s*(?:system:|(?:reactions|intent|texts|kind)["']?\s*[:[]|\/settings\b|\/clear\b|ig:)/im;
const text = zod.string().trim().min(1).max(MAX_TEXT_LENGTH);
const reaction = zod.strictObject({ index: zod.int().min(1).max(MAX_GROUP_SIZE), emoji: zod.enum(["👍", "❤", "🔥", "👏", "😁", "😢", "🎉", "🤔"]) });
const reply = zod.strictObject({ kind: zod.literal(RESULT.REPLY), intent: zod.enum(INTENT), texts: zod.array(text).min(1).max(MAX_REPLY_PARTS) });
const ordinary = zod.strictObject({ kind: reply.shape.kind, intent: reply.shape.intent, reactions: zod.array(reaction).max(MAX_GROUP_SIZE), texts: zod.array(text).max(MAX_REPLY_PARTS) });
const single = ordinary.extend({ reactions: zod.array(reaction.extend({ index: zod.literal(1) })).max(1) });
const business = zod.union([reply, zod.strictObject({ kind: zod.literal(RESULT.NONE), intent: zod.enum([INTENT.WIND_DOWN, INTENT.CLOSE]) }), zod.strictObject({ kind: zod.literal(RESULT.HANDOFF) })]);

function format(schema: zod.ZodType) {
  return { type: "json_schema", json_schema: { name: "decision", strict: true, schema: zod.toJSONSchema(schema, { target: "draft-7" }) } };
}

const formats = { reply: format(reply), ordinary: format(ordinary), single: format(single), business: format(business) };

function invalid(): never {
  throw new ProcessorFailure(JOB_ERROR.OUTPUT);
}

export function needsAnswer(task: TextTask) {
  return task.messages.some(({ text }) => REQUEST.test(text));
}

export function decisionFor(task: TextTask) {
  if (task.type === JOB_TYPE.BUSINESS) {
    return { schema: business, format: formats.business };
  }
  if (task.type === JOB_TYPE.ORDINARY && task.reactionsEnabled !== false) {
    if (task.messages.length === 1) {
      return { schema: single, format: formats.single };
    }
    return { schema: ordinary, format: formats.ordinary };
  }
  return { schema: reply, format: formats.reply };
}

export function parseDecision(task: TextTask, raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return invalid();
  }
  const parsed = decisionFor(task).schema.safeParse(value);
  if (!parsed.success) {
    return invalid();
  }
  const decision = parsed.data;
  if (task.type === JOB_TYPE.BUSINESS && task.messages.some(({ text }) => OWNER_REQUEST.test(text))) {
    return { kind: RESULT.HANDOFF };
  }
  if (decision.kind === RESULT.HANDOFF) {
    return decision;
  }
  if (decision.kind === RESULT.NONE) {
    if (needsAnswer(task)) {
      return invalid();
    }
    return decision;
  }
  const { texts, intent, kind, reactions: proposals }: zod.infer<typeof reply> & { reactions?: zod.infer<typeof reaction>[] } = decision;
  if (new Set(texts).size !== texts.length || texts.some((part) => PROMPT.test(part) || CONTROL.test(part) || INTERNAL.test(part) || part.includes(MESSAGE.BUSINESS_PREFIX.trim()))) {
    return invalid();
  }
  if (task.type === JOB_TYPE.INLINE && texts.join("\n\n").length > MAX_TEXT_LENGTH) {
    return invalid();
  }
  if (task.type === JOB_TYPE.BUSINESS && texts.some((part) => part.length + MESSAGE.BUSINESS_PREFIX.length > MAX_TEXT_LENGTH)) {
    return invalid();
  }
  if (!proposals) {
    return decision;
  }
  if (!texts.length && (!proposals.length || needsAnswer(task))) {
    return invalid();
  }
  const seen = new Set<string>();
  const reactions = proposals.map(({ index, emoji }) => {
    const target = task.messages[index - 1];
    if (!target || seen.has(target.messageId) || !validReaction(emoji)) {
      return invalid();
    }
    seen.add(target.messageId);
    return { messageId: target.messageId, emoji };
  });
  return { kind, intent, texts, reactions };
}
