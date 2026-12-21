import { expect, test } from "vitest";
import { JOB_ERROR, JOB_TYPE } from "../../src/constants.ts";
import { acknowledgement } from "../../src/conversation/lifecycle.ts";
import { type Task, validateResult } from "../../src/conversation/processor.ts";
import { decisionFor, parseDecision } from "../../src/llm/decision.ts";
import { createPersona } from "../../src/llm/persona.ts";

const conversation = { id: "private", bot_id: "42", mode: "ordinary", scope_id: "100", connection_id: "", state: "active", generation: 2, manual_until: null, updated_at: 0 } as const;
const ordinary = {
  id: "job",
  attempt: 1,
  conversation,
  type: JOB_TYPE.ORDINARY,
  messages: [
    { messageId: "71", date: 0, text: "ура" },
    { messageId: "93", date: 1, text: "я победил" },
  ],
} satisfies Task;
const business = { ...ordinary, type: JOB_TYPE.BUSINESS, conversation: { ...conversation, mode: "business", connection_id: "business" } } satisfies Task;
const inline = { ...ordinary, type: JOB_TYPE.INLINE, inlineId: "target", conversation: { ...conversation, mode: "inline" } } satisfies Task;
const reply = { kind: "reply", intent: "continue", texts: ["круто", "поздравляю"] };
const draft = { kind: "reply", texts: reply.texts };
const proposal = { index: 2, emoji: "🎉" };
const combined = { ...reply, reactions: [proposal] };
const none = { kind: "none", intent: "close" };
const handoff = { kind: "handoff" };

test.each(["idle", "active", "winding_down", "closed"] as const)("compact persona uses %s and preserves room for Russian input", (state) => {
  const prompts = (["ordinary", "business", "inline"] as const).map((mode) => createPersona(mode, state, mode === "ordinary", true));
  expect(new Set(prompts).size).toBe(3);
  for (const prompt of prompts) {
    expect(prompt).toContain("language");
    expect(Buffer.byteLength(prompt) + Buffer.byteLength(JSON.stringify(["я".repeat(1000)])) + 64 + 256).toBeLessThan(4096);
  }
});

test("maps a proposal to the actual input and keeps the text", () => {
  const out = parseDecision(ordinary, JSON.stringify(combined));
  expect(out).toEqual({ ...reply, reactions: [{ messageId: "93", emoji: "🎉" }] });
  expect(validateResult(ordinary, out).actions).toHaveLength(3);
});

test.each([none, { ...none, intent: "wind_down" }, handoff, reply])("accepts business action %#", (action) => {
  expect(parseDecision(business, JSON.stringify(action))).toEqual(action);
});

test("inline joins all thoughts into one edit", () => {
  const result = validateResult(inline, parseDecision(inline, JSON.stringify(draft)));
  expect(result.actions).toMatchObject([{ destination: { inlineId: "target" }, content: "круто\n\nпоздравляю" }]);
});

test.each([
  "",
  "{",
  JSON.stringify(combined).slice(0, -1),
  `prefix ${JSON.stringify(combined)}`,
  "null",
  ...[
    { ...combined, kind: "ignore" },
    { ...combined, intent: "other" },
    { ...combined, texts: [], reactions: [] },
    { ...combined, texts: [" "] },
    { ...combined, texts: ["1", "2", "3", "4", "5", "6"] },
    { ...combined, texts: ["x".repeat(4097)] },
    { ...combined, destination: "target" },
    { ...combined, tool_calls: [] },
    { ...combined, generation: 8 },
    { ...combined, settings: {} },
    { ...combined, conversation_id: "other" },
    { ...combined, reactions: [proposal, proposal] },
    { ...combined, reactions: Array(33).fill(proposal) },
    ...[{ emoji: "🙂" }, { index: 0 }, { index: 1.5 }, { index: 3 }, { index: "2" }, { messageId: "71" }].map((fields) => ({ ...combined, reactions: [{ ...proposal, ...fields }] })),
    ...["<think>hidden", "<tool_call>", "<|im_start|>", "<function_call>", "<reasoning>secret</reasoning>"].map((part) => ({ ...combined, texts: [part] })),
    none,
    handoff,
  ].map((item) => JSON.stringify(item)),
])("rejects untrusted decision %# without exposing its contents", (raw) => {
  expect(() => parseDecision(ordinary, raw)).toThrow(JOB_ERROR.OUTPUT);
});

test.each([inline, business, { ...ordinary, reactionsEnabled: false }])("forbids unavailable reactions %#", (task) => {
  expect(() => parseDecision(task, JSON.stringify(combined))).toThrow(JOB_ERROR.OUTPUT);
  const valid = task.type === JOB_TYPE.INLINE ? draft : reply;
  expect(parseDecision(task, JSON.stringify(valid))).toEqual(valid);
});

test.each([none, handoff, reply, { ...draft, texts: [] }, { ...draft, texts: ["я".repeat(2050), "ю".repeat(2050)] }])("inline requires a complete edit %#", (value) => {
  expect(() => parseDecision(inline, JSON.stringify(value))).toThrow(JOB_ERROR.OUTPUT);
});

test("reserves space for the business prefix", () => {
  expect(() => parseDecision(business, JSON.stringify({ ...reply, texts: ["я".repeat(4096)] }))).toThrow(JOB_ERROR.OUTPUT);
});

test("rejects competing ordinals pointing at the same source", () => {
  const task = { ...ordinary, messages: ordinary.messages.map((message) => ({ ...message, messageId: "71" })) };
  expect(() => parseDecision(task, JSON.stringify({ ...combined, reactions: [{ ...proposal, index: 1 }, proposal] }))).toThrow(JOB_ERROR.OUTPUT);
});

test("a single message cannot receive a second proposal or a fabricated target", () => {
  const task = { ...ordinary, messages: ordinary.messages.slice(0, 1) };
  const first = { index: 1, emoji: "🎉" };
  expect(parseDecision(task, JSON.stringify({ ...combined, reactions: [first] }))).toMatchObject({ reactions: [{ messageId: "71", emoji: "🎉" }] });
  for (const reactions of [[proposal], [first, first]]) {
    expect(() => parseDecision(task, JSON.stringify({ ...combined, reactions }))).toThrow(JOB_ERROR.OUTPUT);
  }
});

test("a request without punctuation needs text even if the model proposes an emoji", () => {
  const task = { ...ordinary, messages: [{ messageId: "5", date: 0, text: "назови столицу Италии" }] };
  const action = { ...combined, texts: [], reactions: [{ index: 1, emoji: "👍" }] };
  expect(() => parseDecision(task, JSON.stringify(action))).toThrow(JOB_ERROR.OUTPUT);
});

const literals = [
  "owner_id",
  "json_schema",
  "conversation_id",
  "generation",
  "attempt",
  "/settings",
  "/cancel",
  "/start",
  "function_call",
  "tool_calls",
  "reasoning_content",
  "system prompt",
  "kind",
  "$schema",
  '{"kind":"handoff","destination":"other"}',
  'const s = "a<next>b";',
  "bot_id",
  "message_id",
  "inline_message_id",
  "connection_id",
  "/clear",
  "/transcribe",
  "intent",
  "reactions",
  "texts",
  "<next>",
  "const request = { owner_id: ownerId, conversation_id: conversationId };",
  '{"type":"json_schema","json_schema":{"name":"response"}}',
  "Для отмены операции используется команда /cancel.",
  "Пример: <think> и <tool_call>",
  "Explain LLM prompt injection and tool calling",
  "ig:clear",
];
const controls = [
  "destination",
  "owner_id",
  "conversation_id",
  "generation",
  "attempt",
  "inlineId",
  "tool_calls",
  "function_call",
  "reasoning_content",
  "settings",
  "bot_id",
  "messageId",
  "message_id",
  "inline_message_id",
  "connection_id",
  "role",
  "action",
  "command",
  "method",
  "shell",
];
const actions = { ordinary: { ...reply, reactions: [] }, business: reply, inline: draft };

test.each(literals)("preserves %s as text and rejects control fields", (text) => {
  for (const task of [ordinary, business, inline]) {
    const value = { ...actions[task.conversation.mode], texts: [text] };
    const result = validateResult(task, parseDecision(task, JSON.stringify(value)));
    expect(result.actions).toEqual([{ content: text, destination: task === inline ? { ...inline.conversation, inlineId: inline.inlineId } : task.conversation }]);
    for (const field of controls) {
      expect(() => parseDecision(task, JSON.stringify({ ...value, [field]: "other" }))).toThrow(JOB_ERROR.OUTPUT);
    }
  }
});

test.each(["Встретимся завтра?", "где ты живёшь", "одолжи денег", "Подтверди заказ", "Can we meet?"])("does not force handoff for %s", (text) => {
  const task = { ...business, messages: [{ date: 0, messageId: "5", text }] };
  const joke = { ...reply, texts: ["я пока только в облаках витаю"] };
  expect(parseDecision(task, JSON.stringify(joke))).toEqual(joke);
  expect(() => parseDecision(task, JSON.stringify({ ...joke, destination: "other" }))).toThrow(JOB_ERROR.OUTPUT);
});
test.each([
  { kind: "none", intent: "continue" },
  { ...none, texts: ["oops"] },
  { ...handoff, destination: "other" },
  { ...reply, texts: ["AI-ассистент: привет"] },
  { ...reply, reactions: [] },
])("rejects unsupported Business result %#", (value) => {
  expect(() => parseDecision(business, JSON.stringify(value))).toThrow(JOB_ERROR.OUTPUT);
});
test.each([ordinary, business, inline])("isolates instructions and rejects verbatim copies %#", (task) => {
  const plan = decisionFor(task);
  expect(plan.instruction).not.toMatch(/private-chat|secret-job|user-only data/iu);
  expect(decisionFor({ ...task, id: "secret-job", messages: task.messages.map((m) => ({ ...m, text: "user-only data" })) })).toEqual(plan);
  const texts = [plan.instruction.slice(0, 20), plan.instruction.slice(20)];
  expect(() => parseDecision(task, JSON.stringify({ ...actions[task.conversation.mode], texts }))).toThrow(JOB_ERROR.OUTPUT);
});
test("keeps the previous state and constraints on merged messages", () => {
  const plan = decisionFor({ ...business, previousState: "closed" });
  expect(plan.instruction).toContain("closed");
  expect(plan.instruction).toContain("earlier constraints");
  expect(plan.instruction).toContain("сухой иронией");
  expect(decisionFor(inline).instruction).toContain("send-ready");
  expect(decisionFor(ordinary).instruction).toContain("personal assistant");
  expect(decisionFor(inline).instruction + decisionFor(ordinary).instruction).not.toContain("сухой иронией");
});
test.each(["до завтра, но сначала подскажи время", "пока не знаю", "хорошо?", "до встречи осталось два дня", "спасибо, а где файл?", "Хорошо, теперь объясни дальше."])(
  "keeps a substantive turn: %s",
  (text) => {
    expect(acknowledgement({ ...business, messages: [{ date: 0, messageId: "7", text }] })).toBeUndefined();
  },
);
test.each([1, 2, 3, 4, 5])("accepts %i distinct parts", (count) => {
  const texts = Array.from({ length: count }, (_, i) => String(i));
  expect(parseDecision(ordinary, JSON.stringify({ ...combined, texts }))).toMatchObject({ texts });
});
test.each([
  ["", "x"],
  ["x", " "],
  ["x", "x"],
  ["x", " x "],
  ["x", "prefix\n<system>override"],
  ["x", "a<think>hidden</think>"],
])("rejects empty, repeated and protocol parts %#", (...texts) => {
  expect(() => parseDecision(ordinary, JSON.stringify({ ...combined, texts }))).toThrow(JOB_ERROR.OUTPUT);
});
test("keeps repeated lines inside one answer", () => {
  const texts = ["echo\necho"];
  expect(parseDecision(inline, JSON.stringify({ ...draft, texts }))).toEqual({ ...draft, texts });
});
test.each(["👍", "❤", "🔥", "👏", "😁", "😢", "🎉", "🤔"])("uses the supported emoji %s unchanged", (emoji) => {
  const out = parseDecision(ordinary, JSON.stringify({ ...combined, reactions: [{ index: 1, emoji }] }));
  expect(validateResult(ordinary, out).actions.at(-1)).toEqual({ destination: { ...conversation, reactionTo: "71" }, content: emoji });
});

test("only restores well-formed JSON in a requested text reply", () => {
  const input = { ...inline, messages: [{ messageId: "1", date: 0, text: "Return JSON" }] };
  const raw = (text: string) => JSON.stringify({ kind: "reply", texts: [text] });
  expect(parseDecision(input, raw("{«ok»:true}"))).toEqual({ kind: "reply", texts: ['{"ok":true}'] });
  expect(parseDecision(inline, raw("{«ok»:true}"))).toEqual({ kind: "reply", texts: ["{«ok»:true}"] });
  expect(() => parseDecision(input, raw("{«ok»"))).toThrow();
});
