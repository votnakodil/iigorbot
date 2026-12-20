import type { ReactionTypeEmoji } from "grammy/types";
import { z as zod } from "zod";
import { CONVERSATION_MODE, INTENT, type JOB_ERROR, JOB_TYPE, MAX_GROUP_SIZE, MAX_REPLY_PARTS, POSITIVE_ID, RESULT } from "../constants.ts";
import type { AudioInput } from "../interactions.ts";
import type { Conversation, Outbox } from "../storage/models.ts";
import { validReaction } from "../telegram/api.ts";
import { MAX_TEXT_LENGTH } from "../telegram/constants.ts";
import { MESSAGE } from "../telegram/messages.ts";

export type InputMessage = { media?: import("../interactions.ts").Attachment | undefined; messageId: string; text: string; date: number };
type Input =
  | { type: typeof JOB_TYPE.ORDINARY | typeof JOB_TYPE.BUSINESS; messages: InputMessage[] }
  | { type: typeof JOB_TYPE.INLINE; messages: InputMessage[]; inlineId: string }
  | { type: typeof JOB_TYPE.TRANSCRIBE; audio: AudioInput };

export type Task = Input & { id: string; attempt: number; conversation: Conversation; previousState?: Conversation["state"]; reactionsEnabled?: boolean };

const reaction = zod.strictObject({ messageId: zod.string().regex(POSITIVE_ID), emoji: zod.custom<ReactionTypeEmoji["emoji"]>(validReaction) });

const intent = zod.enum(INTENT).optional();
const reply = zod.strictObject({
  kind: zod.literal(RESULT.REPLY),
  intent,
  texts: zod.array(zod.string().trim().min(1)).max(MAX_REPLY_PARTS).default([]),
  reactions: zod.array(reaction).max(MAX_GROUP_SIZE).default([]),
});

const none = zod.strictObject({ kind: zod.literal(RESULT.NONE), intent });
const handoff = zod.strictObject({ kind: zod.literal(RESULT.HANDOFF) });
const result = zod.discriminatedUnion("kind", [reply, none, handoff]);
export type Processor = (task: Task, signal: AbortSignal, current?: () => boolean) => Promise<zod.input<typeof result>>;
export type Processors = Partial<Record<Task["type"], Processor>>;
type Action = Pick<Outbox, "destination" | "content">;

function limitText(text: string, limit: number) {
  if (text.length <= limit) {
    return text;
  }

  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  const boundary = segments.containing(limit);
  return text.slice(0, boundary?.index ?? limit).trimEnd();
}

export function transcriptParts(text: string, limit = MAX_TEXT_LENGTH) {
  const parts: string[] = [];
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
  while (text.length > limit) {
    const end = graphemes.segment(text).containing(limit)?.index ?? limit;
    if (!end) {
      throw new Error("Oversized grapheme");
    }
    const chunk = text.slice(0, end);
    const sentence = sentences.segment(text).containing(end - 1)?.index ?? 0;
    const boundary = [chunk.lastIndexOf("\n") + 1, sentence, chunk.lastIndexOf(" ") + 1].find((i) => i >= limit * 0.8 && graphemes.segment(text).containing(i)?.index === i);
    const split = boundary ?? end;
    parts.push(text.slice(0, split));
    text = text.slice(split);
  }
  return [...parts, text];
}

export function validateResult(task: Task, value: unknown) {
  const parsed = result.parse(value);
  const actions: Action[] = [];
  if (parsed.kind === RESULT.HANDOFF) {
    return { kind: parsed.kind, actions };
  }
  if (parsed.kind === RESULT.NONE) {
    return { kind: parsed.kind, intent: parsed.intent, actions };
  }

  const chat = task.conversation;
  const inlineId = task.type === JOB_TYPE.INLINE ? task.inlineId : undefined;
  const texts = task.type === JOB_TYPE.TRANSCRIBE ? parsed.texts.flatMap((text) => transcriptParts(text)) : inlineId ? [parsed.texts.join("\n\n")] : parsed.texts;
  const prefix = chat.mode === CONVERSATION_MODE.BUSINESS ? MESSAGE.BUSINESS_PREFIX : "";

  for (const text of texts) {
    const content = limitText(text, MAX_TEXT_LENGTH - prefix.length);
    if (!content) {
      throw new Error("Empty response");
    }

    actions.push({ destination: inlineId ? { ...chat, inlineId } : chat, content });
  }

  const targets = new Set<string>();
  for (const { messageId, emoji } of parsed.reactions) {
    if (task.type !== JOB_TYPE.ORDINARY || targets.has(messageId) || !task.messages.some((message) => message.messageId === messageId)) {
      throw new Error("Invalid reaction target");
    }

    targets.add(messageId);
    actions.push({ destination: { ...chat, reactionTo: messageId }, content: emoji });
  }

  if (!actions.length) {
    throw new Error("Missing action");
  }
  return { kind: parsed.kind, intent: parsed.intent, actions };
}

type FailureCode = (typeof JOB_ERROR)["TEMPORARY" | "UNAVAILABLE" | "TIMEOUT" | "INVALID" | "PROCESSOR" | "OUTPUT"];

export class ProcessorFailure extends Error {
  readonly code: FailureCode;

  constructor(code: FailureCode) {
    super(code);
    this.code = code;
  }
}
