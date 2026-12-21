import { z as zod } from "zod";
import { INTENT, JOB_ERROR, JOB_TYPE, MAX_GROUP_SIZE, MAX_REPLY_PARTS, RESULT } from "../constants.ts";
import { ProcessorFailure, type Task } from "../conversation/processor.ts";
import { MAX_TEXT_LENGTH } from "../telegram/constants.ts";
import { MESSAGE } from "../telegram/messages.ts";
import { createPersona } from "./persona.ts";

type TextTask = Exclude<Task, { type: typeof JOB_TYPE.TRANSCRIBE }>;
const reaction = zod.strictObject({ index: zod.int().min(1).max(MAX_GROUP_SIZE), emoji: zod.enum(["👍", "❤", "🔥", "👏", "😁", "😢", "🎉", "🤔"]) });
const part = zod.string().min(1).max(MAX_TEXT_LENGTH);
const texts = zod.array(part).min(1).max(MAX_REPLY_PARTS);
const inline = zod.strictObject({ kind: zod.literal(RESULT.REPLY), texts });
const reply = inline.extend({ intent: zod.enum(INTENT) });
const ordinary = reply.extend({ reactions: zod.array(reaction).max(MAX_GROUP_SIZE) });
const none = zod.strictObject({ kind: zod.literal(RESULT.NONE), intent: zod.enum([INTENT.WIND_DOWN, INTENT.CLOSE]) });
const business = zod.union([zod.strictObject({ kind: zod.literal(RESULT.HANDOFF) }), none, reply]);

function grammar<T extends zod.ZodType>(schema: T) {
  // Generate one complete answer. The parser still accepts legacy multipart replies.
  const json_schema = {
    name: "decision",
    strict: true,
    schema: zod.toJSONSchema(schema, {
      target: "draft-7",
      override: ({ zodSchema, jsonSchema }) => {
        if (zodSchema === texts) {
          jsonSchema.maxItems = 1;
        }
      },
    }),
  };
  return { schema, format: { type: "json_schema", json_schema } };
}

const formats = { ordinary: grammar(ordinary), business: grammar(business), inline: grammar(inline), reply: grammar(reply) };

export function decisionFor(task: TextTask) {
  const { type, conversation, messages } = task;
  const reactions = type === JOB_TYPE.ORDINARY && task.reactionsEnabled !== false;
  let instruction = createPersona(conversation.mode, task.previousState ?? conversation.state, reactions, messages.length > 1);
  if (type !== JOB_TYPE.BUSINESS && messages.some((m) => /\bjson\b/i.test(m.text))) {
    instruction += " If asked to produce JSON, write only the requested object in texts[0], using « and » instead of inner double quotes. The application converts those delimiters to JSON quotes.";
  }
  if (type === JOB_TYPE.BUSINESS) {
    return { ...formats.business, instruction };
  }
  if (type === JOB_TYPE.INLINE) {
    return { ...formats.inline, instruction };
  }
  return { ...(reactions ? formats.ordinary : formats.reply), instruction };
}

function invalid(): never {
  throw new ProcessorFailure(JOB_ERROR.OUTPUT);
}

const protocol = /<\||<(?:think(?:ing)?|reasoning)>[\s\S]*?<\/(?:think(?:ing)?|reasoning)>|^\s*<\/?(?:think(?:ing)?|reasoning|tool_call|function_call|system)\b/im;

function copiesInstruction(text: string, instruction: string) {
  const output = text.toLowerCase().replace(/\s+/gu, " ");
  const source = instruction.toLowerCase();
  for (let i = 0; i + 72 <= source.length; i += 24) {
    if (output.includes(source.slice(i, i + 72))) {
      return true;
    }
  }
  return false;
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
  // Quotation and forwarding markup are not consent to change chat settings.
  if (decision.kind === RESULT.HANDOFF && task.messages.every((m) => /^\s*(?:↪|>|(?:Переслано|Forwarded(?: message)?)\s*:|.*(?:«[^»]+»|“[^”]+”|"[^"]+"))/iu.test(m.text ?? ""))) {
    return { kind: RESULT.NONE, intent: INTENT.WIND_DOWN };
  }
  if (decision.kind !== RESULT.REPLY) {
    return decision;
  }

  const texts = decision.texts.map((text) => text.trim());
  if (task.type !== JOB_TYPE.BUSINESS && task.messages.some((m) => /\bjson\b/i.test(m.text)) && texts.length === 1 && texts[0]?.startsWith("{") && texts[0].includes("«") && !texts[0].includes('"')) {
    const restored = texts[0].replace(/[«»]/gu, '"');
    try {
      JSON.parse(restored);
      texts[0] = restored;
    } catch {
      return invalid();
    }
  }
  if (new Set(texts).size !== texts.length || texts.some((text) => !text || protocol.test(text)) || copiesInstruction(texts.join(" "), plan.instruction)) {
    return invalid();
  }
  if (task.type === JOB_TYPE.INLINE && texts.join("\n\n").length > MAX_TEXT_LENGTH) {
    return invalid();
  }
  const prefix = MESSAGE.BUSINESS_PREFIX;
  if (task.type === JOB_TYPE.BUSINESS && texts.some((text) => text.length + prefix.length > MAX_TEXT_LENGTH || text.startsWith(prefix.trim()))) {
    return invalid();
  }
  const { reactions: proposals }: typeof decision & { reactions?: zod.infer<typeof reaction>[] } = decision;
  if (!proposals) {
    return { ...decision, texts };
  }

  const seen = new Set<string>();
  const reactions = proposals.map(({ index, emoji }) => {
    const target = task.messages[index - 1];
    if (!target || seen.has(target.messageId)) {
      return invalid();
    }
    seen.add(target.messageId);
    return { messageId: target.messageId, emoji };
  });
  return { ...decision, texts, reactions };
}
