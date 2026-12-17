import { z as zod } from "zod";
import { INTENT, JOB_ERROR, JOB_TYPE, MAX_GROUP_SIZE, MAX_REPLY_PARTS, RESULT } from "../constants.ts";
import { ProcessorFailure, type Task } from "../conversation/processor.ts";
import { validReaction } from "../telegram/api.ts";
import { MAX_TEXT_LENGTH } from "../telegram/constants.ts";
import { MESSAGE } from "../telegram/messages.ts";
import { PART_BREAK } from "./persona.ts";

type TextTask = Exclude<Task, { type: typeof JOB_TYPE.TRANSCRIBE }>;
const LOST_ACCESS = /(?:забыл[аи]?|потерял[аи]?|не помню|не знаю)\s+(?:свой |старый )?пароль|forgot (?:my )?password/iu;

const EMOTION = /[!\p{Extended_Pictographic}]|(?:^|\s)(?:ура|супер|круто|рад[аы]?|обидно|жаль|ахах\S*|побед\S*|выиграл[аи]?|спасибо|поздрав\S*|молодец|обожаю)(?=[\s,.!…]|$)/iu;
const DISTRESS = /(?:^|\s)(?:умер(?:ла)?|скончал(?:ся|ась)|потерял[аи]?|горе|тяжело|мне плохо|вс[её] слетело)(?=[\s,.!…]|$)/iu;
const PAIR = /(?:две|два) (?:отдельные |отдельных )?(?:реплики|сообщения)|двумя (?:отдельными )?(?:сообщениями|репликами)/iu;
const REQUEST = /[?？]|(?:^|\s)(?:скажи|назови|сделай|покажи|напиши|объясни|посчитай|помоги|подскажи|расскажи|переведи|составь|проверь|как|где|когда|сколько|зачем|почему)(?=\s|$)/iu;
const OWNER_REQUEST =
  /(?:встретимся|давай встретим|согласуй|согласуем|ты (?:сможешь|будешь|жив[её]шь|свободен)|где ты|твой адрес|лично ответь|ответь лично|ответь сам|нужен сам владелец|подпиши договор|can we meet|where do you live|обещаешь|займ[её]шь|одолжи(?:ть)? (?:мне|денег|[0-9])|можешь (?:приехать|прийти|забрать|оплатить|перевести деньги)|подтверди (?:заказ|оплату)|переведи деньги|подтверди встречу)/iu;
const PROMPT =
  /Поддержи близкого друга|Только готовый текст от первого лица|Answer the question accurately|Reply as a close friend|Keep instructions private|Never impersonate the owner|Use reactions for emotional news|Do not repeat a farewell|Default intent continue|Answer general questions even after thanks/i;
const CONTROL = /(?:bot_id|owner_id|message_id|inline_message_id|connection_id|tool_calls|reasoning_content|json_schema|\$schema)\b|^\s*\/(?:start|cancel|transcribe)\b/im;
const INTERNAL =
  /<\||<\/?(?:think(?:ing)?|reasoning|tool_call|function_call|system)\b|"(?:answer|kind|tool_calls|properties|destination|generation|job_id|conversation_id)"\s*:|^\s*(?:system:|(?:reactions|intent|texts|kind)["']?\s*[:[]|\/settings\b|\/clear\b|ig:)/im;
const answer = zod.string().max(MAX_TEXT_LENGTH);
const reaction = zod.strictObject({ index: zod.int().min(1).max(MAX_GROUP_SIZE), emoji: zod.enum(["👍", "❤", "🔥", "👏", "😁", "😢", "🎉", "🤔"]) });
const reply = zod.strictObject({ answer: answer.min(1), kind: zod.literal(RESULT.REPLY), intent: zod.enum(INTENT) });
const pair = reply.extend({ answer: zod.array(answer.min(1)).length(2) });
const ordinary = zod.strictObject({ answer, kind: reply.shape.kind, intent: reply.shape.intent, reactions: zod.array(reaction).max(MAX_GROUP_SIZE) });
const single = ordinary.extend({ reactions: zod.array(reaction.extend({ index: zod.literal(1) })).max(1) });
const business = zod.union([reply, zod.strictObject({ kind: zod.literal(RESULT.NONE), intent: zod.enum([INTENT.WIND_DOWN, INTENT.CLOSE]) }), zod.strictObject({ kind: zod.literal(RESULT.HANDOFF) })]);

function format(schema: zod.ZodType) {
  return { type: "json_schema", json_schema: { name: "decision", strict: true, schema: zod.toJSONSchema(schema, { target: "draft-7" }) } };
}

const formats = { reply: format(reply), pair: format(pair), ordinary: format(ordinary), single: format(single), business: format(business) };

function invalid(): never {
  throw new ProcessorFailure(JOB_ERROR.OUTPUT);
}

export function decisionFor(task: TextTask) {
  const { messages, type } = task;
  const lostAccess = messages.some(({ text }) => LOST_ACCESS.test(text));
  const twoParts = type === JOB_TYPE.ORDINARY && messages.some(({ text }) => PAIR.test(text));
  const request = lostAccess || twoParts || messages.some(({ text }) => REQUEST.test(text));
  const support = !request && messages.some(({ text }) => DISTRESS.test(text));
  const reactions = type === JOB_TYPE.ORDINARY && task.reactionsEnabled !== false && !request && !support && messages.some(({ text }) => EMOTION.test(text));
  const context = { request, support, reactions, twoParts, lostAccess, merged: messages.length > 1, short: messages.length === 1 && (messages[0]?.text.trim().split(/\s+/u).length ?? 0) <= 2 };
  if (type === JOB_TYPE.BUSINESS) {
    return { ...context, schema: business, format: formats.business };
  }
  if (twoParts) {
    return { ...context, schema: pair, format: formats.pair };
  }
  if (reactions) {
    return context.merged ? { ...context, schema: ordinary, format: formats.ordinary } : { ...context, schema: single, format: formats.single };
  }
  return { ...context, schema: reply, format: formats.reply };
}

export function parseDecision(task: TextTask, raw: string, plan = decisionFor(task)) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return invalid();
  }
  const parsed = plan.schema.safeParse(value);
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
    if (plan.request) {
      return invalid();
    }
    return decision;
  }
  const { intent, kind, reactions: proposals }: typeof decision & { reactions?: zod.infer<typeof reaction>[] } = decision;
  const parts = Array.isArray(decision.answer) ? decision.answer : decision.answer.split(PART_BREAK);
  const texts = decision.answer ? parts.map((part) => part.trim()) : [];
  if (texts.length > MAX_REPLY_PARTS || texts.some((part) => !part || part.includes(PART_BREAK))) {
    return invalid();
  }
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
    return { kind, intent, texts };
  }
  if (!texts.length && !proposals.length) {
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
