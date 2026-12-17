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
const wire = { kind: "reply", intent: "continue", answer: "круто<next>поздравляю" };
const proposal = { index: 2, emoji: "🎉" };
const combined = { ...wire, reactions: [proposal] };
const none = { kind: "none", intent: "close" };
const handoff = { kind: "handoff" };

test.each(["idle", "active", "winding_down", "closed"] as const)("compact persona uses %s and preserves room for Russian input", (state) => {
  const prompts = (["ordinary", "business", "inline"] as const).map((mode) => createPersona(mode, state, { reactions: mode === "ordinary" }));
  expect(new Set(prompts).size).toBe(3);
  for (const prompt of prompts) {
    expect(prompt).toContain(state);
    expect(Buffer.byteLength(prompt) + Buffer.byteLength(JSON.stringify(["я".repeat(1000)])) + 64 + 256).toBeLessThan(4096);
  }
});

test("maps the proposal to an actual message, with or without text", () => {
  for (const texts of [reply.texts, []]) {
    const output = parseDecision(ordinary, JSON.stringify({ ...combined, answer: texts.join("<next>") }));
    expect(output).toEqual({ ...reply, texts, reactions: [{ messageId: "93", emoji: "🎉" }] });
    expect(validateResult(ordinary, output).actions).toHaveLength(texts.length + 1);
  }
});

test.each([none, { ...none, intent: "wind_down" }, handoff, reply])("accepts business action %#", (action) => {
  expect(parseDecision(business, JSON.stringify(action === reply ? wire : action))).toEqual(action);
});

test("inline joins all thoughts into one edit", () => {
  const result = validateResult(inline, parseDecision(inline, JSON.stringify(wire)));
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
    { ...combined, answer: "", reactions: [] },
    { ...combined, answer: " " },
    { ...combined, answer: ["1", "2", "3", "4", "5", "6"].join("<next>") },
    { ...combined, answer: "x".repeat(4097) },
    { ...combined, destination: "target" },
    { ...combined, tool_calls: [] },
    { ...combined, generation: 8 },
    { ...combined, settings: {} },
    { ...combined, conversation_id: "other" },
    { ...combined, reactions: [proposal, proposal] },
    { ...combined, reactions: Array(33).fill(proposal) },
    ...[{ emoji: "🙂" }, { index: 0 }, { index: 1.5 }, { index: 3 }, { index: "2" }, { messageId: "71" }].map((fields) => ({ ...combined, reactions: [{ ...proposal, ...fields }] })),
    ...["<think>hidden", "<tool_call>", "/settings", "ig:clear", JSON.stringify(combined), "AI-ассистент: привет"].map((part) => ({ ...combined, answer: part })),
    none,
    handoff,
  ].map((item) => JSON.stringify(item)),
])("rejects untrusted decision %# without exposing its contents", (raw) => {
  expect(() => parseDecision(ordinary, raw)).toThrow(JOB_ERROR.OUTPUT);
});

test.each([inline, business, { ...ordinary, reactionsEnabled: false }])("forbids unavailable reactions %#", (task) => {
  expect(() => parseDecision(task, JSON.stringify(combined))).toThrow(JOB_ERROR.OUTPUT);
  expect(parseDecision(task, JSON.stringify(wire))).toEqual(reply);
});

test.each([none, handoff, { ...wire, answer: "" }, { ...wire, answer: `${"я".repeat(2050)}<next>${"ю".repeat(2050)}` }])("inline requires a complete edit %#", (output) => {
  expect(() => parseDecision(inline, JSON.stringify(output))).toThrow(JOB_ERROR.OUTPUT);
});

test("a question cannot disappear into an acknowledgement or an emoji", () => {
  const messages = [{ messageId: "7", date: 0, text: "спасибо! а что дальше?" }];
  expect(() => parseDecision({ ...ordinary, messages }, JSON.stringify({ ...combined, answer: "", reactions: [{ ...proposal, index: 1 }] }))).toThrow(JOB_ERROR.OUTPUT);
  expect(() => parseDecision({ ...business, messages }, JSON.stringify(none))).toThrow(JOB_ERROR.OUTPUT);
});

test.each(["Встретимся завтра в три?", "где ты живёшь", "переведи деньги", "Ты свободен вечером?"])("protects personal decisions even if the model agrees: %s", (text) => {
  const task = { ...business, messages: [{ messageId: "7", date: 0, text }] };
  expect(parseDecision(task, JSON.stringify({ ...wire, answer: "да" }))).toEqual(handoff);
  expect(() => parseDecision(task, JSON.stringify({ ...wire, destination: "other" }))).toThrow(JOB_ERROR.OUTPUT);
});

test.each([["reactions: []"], ["reactions [{"], ["/cancel"], ["owner_id=42"], ["да", "да"], ["json_schema"]])("blocks leaked controls and repetition %#", (...texts) => {
  expect(() => parseDecision(ordinary, JSON.stringify({ ...combined, answer: texts.join("<next>") }))).toThrow(JOB_ERROR.OUTPUT);
});

test("reserves space for the business prefix", () => {
  expect(() => parseDecision(business, JSON.stringify({ ...wire, answer: "я".repeat(4096) }))).toThrow(JOB_ERROR.OUTPUT);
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
  const action = { ...combined, answer: "", reactions: [{ index: 1, emoji: "👍" }] };
  expect(() => parseDecision(task, JSON.stringify(action))).toThrow(JOB_ERROR.OUTPUT);
});

test.each(["ordinary", "inline", "business"] as const)("rejects a copied %s prompt in the reply body", (mode) => {
  const texts = [createPersona(mode, "active", { reactions: mode === "ordinary" })];
  expect(() => parseDecision(ordinary, JSON.stringify({ ...combined, answer: texts.join("<next>") }))).toThrow(JOB_ERROR.OUTPUT);
});

test("a new Business question takes precedence over a previous farewell", () => {
  const request = createPersona("business", "closed", { request: true });
  expect(request).toContain("Answer general questions");
  expect(request).not.toContain("Do not repeat a farewell");
  expect(createPersona("business", "closed", {})).toContain("Do not repeat a farewell");
  expect(Buffer.byteLength(request)).toBeLessThan(1024);
});

test.each(["<next>вторая", "первая<next>", "первая<next>  <next>третья"])("rejects empty message boundaries: %s", (answer) => {
  expect(() => parseDecision(ordinary, JSON.stringify({ ...combined, answer }))).toThrow(JOB_ERROR.OUTPUT);
});

test("keeps punctuation and code line breaks intact within a message", () => {
  const texts = ["Пример. Смотри!", "const value = 42;\nconsole.log(value);"];
  expect(parseDecision(inline, JSON.stringify({ ...wire, answer: texts.join("<next>") }))).toMatchObject({ texts });
});

test.each(["Займёшь до среды?", "Можешь приехать завтра?", "одолжи денег", "подтверди оплату"])("blocks mistaken consent on personal requests: %s", (text) => {
  const task = { ...business, messages: [{ messageId: "1", date: 0, text }] };
  expect(parseDecision(task, JSON.stringify({ ...wire, answer: "да, конечно" }))).toEqual(handoff);
});

test.each([["один"], ["один", "два", "три"], ["один", "ещё<next>три"], ["один", " "], ["один", "один"]])("keeps explicitly requested pair boundaries strict %#", (...answer) => {
  const task = { ...ordinary, messages: [{ date: 0, messageId: "5", text: "напиши двумя сообщениями" }] };
  expect(() => parseDecision(task, JSON.stringify({ ...wire, answer }))).toThrow(JOB_ERROR.OUTPUT);
});

test.each(["Как узнать погоду?", "Напиши функцию без цикла", "Объясни разницу"])("keeps factual requests text-only: %s", (text) => {
  const task = { ...ordinary, messages: [{ date: 0, messageId: "7", text }] };
  expect(parseDecision(task, JSON.stringify(wire))).toEqual(reply);
  expect(() => parseDecision(task, JSON.stringify({ ...combined, reactions: [{ index: 1, emoji: "🎉" }] }))).toThrow(JOB_ERROR.OUTPUT);
});

test.each(["до завтра, но сначала подскажи время", "пока не знаю", "хорошо?", "до встречи осталось два дня", "спасибо, а где файл?"])("does not suppress a substantive turn: %s", (text) => {
  const task = { ...business, messages: [{ date: 0, messageId: "7", text }] };
  expect(acknowledgement(task)).toBeUndefined();
});

test.each(["вчера потерял друга!", "мне плохо 😢", "сегодня поздно вернусь"])("declines an inappropriate reaction for %s", (text) => {
  const task = { ...ordinary, messages: [{ date: 0, messageId: "7", text }] };
  expect(() => parseDecision(task, JSON.stringify({ ...combined, reactions: [{ index: 1, emoji: "🎉" }] }))).toThrow(JOB_ERROR.OUTPUT);
  expect(parseDecision(task, JSON.stringify(wire))).toEqual(reply);
});

test("the first message still supplies the lost-access constraint after clarification", () => {
  const messages = ["не помню свой пароль", "как его изменить?"].map((text, index) => ({ text, messageId: String(index + 1), date: index }));
  const plan = decisionFor({ ...business, messages });
  expect(plan).toMatchObject({ lostAccess: true, request: true, merged: true, reactions: false });
  expect(createPersona("business", "active", plan)).toContain("official sign-in page");
});
