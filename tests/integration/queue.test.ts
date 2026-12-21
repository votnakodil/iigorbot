import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runApplication } from "../../src/application.ts";
import { loadConfig } from "../../src/config/index.ts";
import { DAY_MS, JOB_ERROR, JOB_TYPE, MAX_GROUP_SIZE } from "../../src/constants.ts";
import { dispatch } from "../../src/conversation/dispatcher.ts";
import { type Processor, ProcessorFailure, type Task, validateResult } from "../../src/conversation/processor.ts";
import { startQueue } from "../../src/conversation/queue.ts";
import * as media from "../../src/llm/media.ts";
import { createTextProcessors } from "../../src/llm/processor.ts";
import { providers } from "../../src/llm/router.ts";
import { DEFAULT_POLICY } from "../../src/preferences.ts";
import { model } from "../../src/storage/ai.ts";
import { type ConversationIdentity, Storage } from "../../src/storage/index.ts";
import { migrate, migrations } from "../../src/storage/migrations.ts";
import { createTelegramTransport, DeliveryRefusal, type TelegramTransport } from "../../src/telegram/api.ts";
import { normalizeBatch } from "../../src/telegram/normalize.ts";
import { validEnvironment } from "../config-fixture.ts";

const base = 1_700_000_000_000;
const DELIVERY_TIME = base + 1000;
const owner = { id: 100, is_bot: false };
const ordinary = { bot_id: "42", mode: "ordinary", scope_id: "100", connection_id: "" } as const;
const policy = { ...DEFAULT_POLICY, reactionProbability: 1 };
const options = { botId: "42", ownerId: "100", policy, types: Object.values(JOB_TYPE) };
const getMe = async () => ({ id: 42, is_bot: true, first_name: "Test", username: "test_bot" });
const idle = { getMe, getUpdates: async () => [] };
const signal = new AbortController().signal;
let storage: Storage;
let directory: string;
let path: string;
let worker: ReturnType<typeof startQueue> | undefined;
let sequence: number;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(base);
  directory = mkdtempSync(join(tmpdir(), "queue-"));
  path = join(directory, "test.sqlite");
  storage = Storage.open(path);
  sequence = 0;
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  storage.close();
  rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
});

function commit(events: unknown[], botId = "42") {
  const at = Date.now();
  const batch = normalizeBatch(events, botId, "100", at);
  storage.commitUpdates(botId, storage.getCursor(botId)?.last_committed_offset, batch, at);
  worker?.wake();
  return batch;
}

function message(id: number, text = String(id)) {
  return { update_id: ++sequence, message: { message_id: id, from: owner, chat: { id: 100, type: "private" }, date: base / 1000, text } };
}

function incoming(id: number, at = 0) {
  vi.setSystemTime(base + at);
  commit([message(id)]);
}

function chat(identity: ConversationIdentity = ordinary) {
  const conversation = storage.getConversation(identity);
  if (!conversation) {
    throw new Error("Missing conversation");
  }
  return conversation.id;
}

function key(id: number) {
  return JSON.stringify([chat(), String(id)]);
}

function restart() {
  storage.close();
  storage = Storage.open(path);
}

function reserve(at = 1000) {
  const task = storage.queue(options).reserve(base + at, []).task;
  if (!task) {
    throw new Error("Missing task");
  }
  return task;
}

function prepare(task: Task, texts = ["first", "second"], at = 1000) {
  const queue = storage.queue(options);
  queue.complete(task, validateResult(task, { kind: "reply", texts }), base + at);
  return queue;
}

function launch(processor: Processor, maxHeavyOperations = 1, transport: TelegramTransport = idle) {
  const processors = { ordinary_text: processor, business_text: processor, inline_text: processor };
  worker = startQueue({
    ...options,
    storage,
    transport,
    processors,
    signal,
    maxHeavyOperations,
    now: Date.now,
    onError: () => {
      throw new Error("Worker failed");
    },
  });
}

function business(id = 200, connection = "biz") {
  const identity = { ...ordinary, mode: "business", connection_id: connection, scope_id: String(id) } as const;
  const conversation = storage.createConversation(identity);
  storage.saveSettings({ conversation_id: conversation.id, allow_auto: true, owner_pause: false, tool_policy: policy.tools, style: {}, retention: {} });
  commit([rights(connection, true), businessMessage(id, connection)]);
  return identity;
}

function rights(id: string, can_reply: boolean) {
  return { update_id: ++sequence, business_connection: { id, user: owner, is_enabled: true, rights: { can_reply } } };
}

function businessMessage(id = 200, connection = "biz", from = { id, is_bot: false }) {
  return { update_id: ++sequence, business_message: { message_id: sequence, business_connection_id: connection, from, chat: { id, type: "private" }, text: "hi", date: base / 1000 } };
}

test("debounces on receipt, survives restart and replay, keeps original jobs and one turn", async () => {
  incoming(1);
  incoming(2, 400);
  incoming(3, 800);
  commit([message(2)]);
  restart();
  const queue = storage.queue(options);
  expect(queue.reserve(base + 1799, [])).toEqual({ at: base + 1800 });
  const processor = vi.fn<Processor>(async () => ({ kind: "reply", texts: ["a", "b"] }));
  const sent: string[] = [];
  launch(processor, 2, {
    ...idle,
    sendMessage: async (_, text) => {
      using database = new Database(path, { readOnly: true });
      expect(database.prepare("SELECT state FROM outbox WHERE part=?").get(sent.length + 1)?.state).toBe("sending");
      sent.push(text);
      return { message_id: 100 + sent.length, chat: { id: 100 }, text };
    },
  });
  await vi.advanceTimersByTimeAsync(1005);
  expect(sent).toEqual(["a"]);
  expect(processor).toHaveBeenCalledOnce();
  expect(processor.mock.calls[0]?.[0]).toMatchObject({ messages: [1, 2, 3].map((id) => ({ messageId: String(id), text: String(id), date: base })) });
  expect(queue.reserve(base + 5000, []).task).toBeUndefined();
  await vi.advanceTimersByTimeAsync(320);
  expect(sent).toEqual(["a", "b"]);
  expect(storage.getOutbox(key(1)).map((part) => part.telegram_message_id)).toEqual(["101", "102"]);
  expect([1, 2, 3].map((id) => storage.getJob(key(id))?.status)).toEqual(["sent", "sent", "sent"]);
  const recent = storage.recentInteractions(chat(), 1);
  expect(recent).toHaveLength(5);
  expect(new Set(recent.map((row) => row.turn_id))).toEqual(new Set([key(1)]));
  expect(vi.getTimerCount()).toBe(0);
});

test("caps wait at five seconds and opens another group at the boundary", () => {
  for (let index = 0; index < 6; index++) {
    incoming(index + 1, index * 900);
  }
  incoming(7, 5000);
  expect(storage.getJob(key(1))?.not_before).toBe(base + 5000);
  const task = reserve(5000);
  expect(task.id).toBe(key(1));
  expect(storage.queue(options).reserve(base + 8000, []).task).toBeUndefined();
  prepare(task, ["a"], 5000);
  expect(storage.queue(options).reserve(base + 8000, []).task).toBeUndefined();
  expect(storage.history(chat()).at(-1)?.turn_id).toBe(key(7));
});

test("splits large bursts without dropping messages or crossing bots", () => {
  commit(Array.from({ length: MAX_GROUP_SIZE + 1 }, (_, index) => message(index + 1)));
  commit([message(1)], "43");
  const task = reserve();
  expect(task.type === "ordinary_text" && task.messages.length).toBe(MAX_GROUP_SIZE);
  expect(storage.history(chat()).at(-1)?.turn_id).toBe(key(MAX_GROUP_SIZE + 1));
  expect(storage.queue({ ...options, botId: "43" }).reserve(base + 1000, []).task?.conversation.bot_id).toBe("43");
});

test.each([1, 2])("limits processors to %i while accepting new work and releasing failed slots", async (limit) => {
  business();
  business(201);
  business(200, "second");
  const gate = Promise.withResolvers<void>();
  const processor = vi.fn<Processor>(async () => {
    await gate.promise;
    throw new Error("private input");
  });
  launch(processor, limit);
  await vi.advanceTimersByTimeAsync(1010);
  expect(processor).toHaveBeenCalledTimes(limit);
  await vi.advanceTimersByTimeAsync(4000);
  commit([businessMessage()]);
  expect(storage.history(chat({ ...ordinary, mode: "business", connection_id: "biz", scope_id: "200" }))).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1010);
  expect(processor).toHaveBeenCalledTimes(limit);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(20);
  expect(processor).toHaveBeenCalledTimes(4);
  using database = new Database(path);
  expect(database.prepare("SELECT DISTINCT status,error_code FROM jobs").all()).toEqual([{ status: "dead", error_code: "processor_failed" }]);
});

test("a slow send releases the heavy slot and still blocks the same dialog", async () => {
  incoming(1);
  business();
  const gate = Promise.withResolvers<void>();
  const processor = vi.fn<Processor>(async () => ({ kind: "reply", texts: ["ok"] }));
  launch(processor, 1, {
    ...idle,
    sendMessage: async (destination, text) => {
      await gate.promise;
      return { message_id: 500 + ++sequence, chat: { id: Number(destination.chatId) }, text, business_connection_id: destination.mode === "business" ? "biz" : undefined };
    },
  });
  await vi.advanceTimersByTimeAsync(1010);
  commit([message(2)]);
  await vi.advanceTimersByTimeAsync(1010);
  expect(processor).toHaveBeenCalledTimes(2);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10);
  expect(processor).toHaveBeenCalledTimes(3);
});

test("unsupported transcription stays queued, commands never become text jobs", async () => {
  const audio = message(3);
  commit([message(1), message(2, "/transcribe"), { ...audio, update_id: ++sequence, message: { ...audio.message, text: undefined, voice: { file_id: "sample" } } }, message(4)]);
  const processor = vi.fn<Processor>(async () => ({ kind: "none" }));
  launch(processor);
  await vi.advanceTimersByTimeAsync(1100);
  expect(processor).toHaveBeenCalledTimes(2);
  expect(storage.getJob(key(2))).toBeUndefined();
  expect(storage.getJob(JSON.stringify([chat(), "3", "transcribe"]))?.status).toBe("queued");
  expect(vi.getTimerCount()).toBe(0);
  expect(reserve(1100)).toMatchObject({ type: "transcribe", audio: { file_id: "sample" } });
});

test("rejects invalid results, bounds text at grapheme boundaries and distinguishes handoff", () => {
  incoming(1);
  const task = reserve();
  for (const bad of [{}, { kind: "reply" }, { kind: "reply", texts: [" "] }, { kind: "reply", texts: Array(6).fill("a") }, { kind: "reply", reactions: [{ messageId: "2", emoji: "🔥" }] }]) {
    expect(() => validateResult(task, bad)).toThrow();
  }
  const text = "a".repeat(4095);
  expect(validateResult(task, { kind: "reply", texts: [`${text}👩‍💻`] }).actions[0]?.content).toBe(text);
  storage.queue(options).complete(task, validateResult(task, { kind: "handoff" }), base + 1000);
  using database = new Database(path);
  expect(database.prepare("SELECT status,outcome FROM jobs").get()).toEqual({ status: "ready", outcome: "handoff" });
  expect(storage.getOutbox(task.id)).toEqual([]);
});

test("rolls back result, claims and parts on SQLite failure", () => {
  incoming(1);
  const task = reserve();
  using database = new Database(path);
  const trigger = `CREATE TRIGGER fail BEFORE INSERT ON outbox WHEN NEW.part=2 BEGIN SELECT RAISE(ABORT,'rollback'); END`;
  database.exec(trigger);
  const result = validateResult(task, { kind: "reply", texts: ["first"], reactions: [{ messageId: "1", emoji: "🔥" }] });
  expect(() => storage.queue(options).complete(task, result, base + 1000)).toThrow("rollback");
  expect(storage.getJob(task.id)?.status).toBe("running");
  expect(storage.getOutbox(task.id)).toEqual([]);
  expect(database.prepare("SELECT * FROM reaction_claims").all()).toEqual([]);
  expect(database.prepare("SELECT * FROM reaction_decisions").all()).toEqual([]);
});

test.each(["uncertain", "refused", "cancelled"] as const)("stops after partial delivery on %s, including after restart", (state) => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task, ["one", "two", "three"]);
  const first = take(DELIVERY_TIME, queue);
  expect(queue.takePart(base + 1000, []).part).toBeUndefined();
  queue.delivered(first, { state: "confirmed", messageId: "10", text: "one" }, base + 1000);
  restart();
  const restored = storage.queue(options);
  expect(restored.takePart(base + 1200, []).part).toBeUndefined();
  const second = take(base + 1500, restored);
  restored.delivered(second, { state }, base + 1500);
  restart();
  expect(storage.queue(options).takePart(base + 5000, []).part).toBeUndefined();
  expect(storage.getOutbox(task.id).map((item) => item.state)).toEqual(["sent", state === "uncertain" ? "uncertain" : "cancelled", "cancelled"]);
  expect(storage.history(chat()).map((row) => row.content)).toEqual(["1", "one"]);
});

test("429 waits for retry_after once, with safe refusal and network uncertainty", async () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  const part = take(DELIVERY_TIME, queue);
  const fake = vi.fn(async () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 2 }, description: "hidden" }));
  const transport = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, fake);
  const result = await dispatch(part, transport, signal);
  expect(result).toEqual({ state: "refused", retryMs: 2000 });
  queue.delivered(part, result, base + 1000);
  expect(queue.takePart(base + 2999, [])).toEqual({ at: base + 3000 });
  const retry = take(base + 3000, queue);
  queue.delivered(retry, result, base + 3000);
  expect(storage.getJob(task.id)?.status).toBe("dead");
  expect(storage.getOutbox(task.id)[0]?.attempts).toBe(2);
  fake.mockRejectedValueOnce(new Error("secret"));
  expect(await dispatch(part, transport, signal)).toEqual({ state: "uncertain" });
  expect(await dispatch(part, transport, AbortSignal.abort())).toEqual({ state: "cancelled" });
  expect(fake).toHaveBeenCalledTimes(2);
});

test("persists decisions per message and shares exclusive claims across direct and queued reactions", async () => {
  commit([message(1), message(2), message(3)]);
  expect(storage.reactionDecision(ordinary, "2", 0, 0)).toBe(false);
  const task = reserve();
  const reactions = ["1", "2", "3"].map((messageId) => ({ messageId, emoji: "🔥" }));
  storage.queue(options).complete(task, validateResult(task, { kind: "reply", reactions }), base + 1000);
  restart();
  expect(storage.claimOrdinaryReaction(ordinary, "3", 0)).toBe(false);
  const targets: string[] = [];
  const processor = vi.fn<Processor>();
  launch(processor, 1, {
    ...idle,
    setMessageReaction: async (target) => {
      if (target.mode === "ordinary") {
        targets.push(target.messageId);
      }
      return true;
    },
  });
  await vi.advanceTimersByTimeAsync(1050);
  expect(processor).not.toHaveBeenCalled();
  expect(targets).toEqual(["1", "3"]);
  using database = new Database(path);
  expect(database.prepare("SELECT allowed FROM reaction_decisions ORDER BY job_id").all()).toEqual([{ allowed: 1 }, { allowed: 0 }, { allowed: 1 }]);
  expect(database.prepare("SELECT * FROM reaction_claims").all()).toHaveLength(2);
  expect(storage.getOutbox(task.id).map((part) => part.state)).toEqual(["sent", "sent"]);
});

test.each(["global", "user", "zero"])("checks %s reaction veto again after commit", (mode) => {
  incoming(1);
  const task = reserve();
  const result = validateResult(task, { kind: "reply", reactions: [{ messageId: "1", emoji: "👍" }] });
  storage.queue(options).complete(task, result, base + 1000);
  using database = new Database(path);
  const save = `INSERT INTO bot_preferences(bot_id,owner_id,business_all,reactions_enabled,reaction_probability) VALUES ('42','100',0,?,?)`;
  database.prepare(save).run(Number(mode !== "user"), Number(mode !== "zero"));
  const queue = storage.queue({ ...options, policy: { ...policy, reactionsEnabled: mode !== "global" } });
  expect(queue.takePart(base + 1000, []).part).toBeUndefined();
  expect(storage.getOutbox(task.id)[0]?.state).toBe("cancelled");
});

test("edits independent inline destinations once each with no ordinary history or fallback", async () => {
  incoming(1);
  const [query] = commit([{ update_id: ++sequence, inline_query: { id: "query", from: owner, query: "inline" } }]);
  if (query?.effect?.kind !== "inline_query") {
    throw new Error("invalid query");
  }
  const result_id = query.effect.resultId;
  commit(["left", "right"].map((inline_message_id) => ({ update_id: ++sequence, chosen_inline_result: { from: owner, result_id, inline_message_id, query: "inline" } })));
  const edits = vi.fn(async () => true);
  const send = vi.fn();
  const tasks: Task[] = [];
  launch(
    async (task) => {
      tasks.push(task);
      return { kind: "reply", texts: ["one", "two"] };
    },
    2,
    { ...idle, editInlineMessage: edits, sendMessage: send },
  );
  await vi.advanceTimersByTimeAsync(20);
  expect(edits.mock.calls).toEqual([
    ["left", "one\n\ntwo", expect.anything()],
    ["right", "one\n\ntwo", expect.anything()],
  ]);
  expect(send).not.toHaveBeenCalled();
  expect(tasks.map((task) => task.type === "inline_text" && task.messages.map((message) => message.text))).toEqual([["inline"], ["inline"]]);
  for (const task of tasks) {
    expect(() => validateResult(task, { kind: "reply", reactions: [{ messageId: "1", emoji: "👍" }] })).toThrow();
  }
});

test("business send uses the connection and records the actual prefixed response", async () => {
  business();
  const task = reserve();
  expect(() => validateResult(task, { kind: "reply", reactions: [{ messageId: "2", emoji: "👍" }] })).toThrow();
  const queue = prepare(task, ["ok"]);
  const part = take(DELIVERY_TIME, queue);
  const calls: unknown[] = [];
  const transport = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, async (_, init) => {
    const body = JSON.parse((init as { body: string }).body);
    calls.push(body);
    return Response.json({ ok: true, result: { message_id: 9, chat: { id: 200 }, business_connection_id: "biz", text: body.text } });
  });
  queue.delivered(part, await dispatch(part, transport, signal), base + 1001);
  expect(calls).toEqual([{ chat_id: "200", business_connection_id: "biz", text: "AI-ассистент: ok" }]);
  expect(storage.history(task.conversation.id).at(-1)?.content).toBe("AI-ассистент: ok");
});

test.each(["manual", "rights", "delete", "pause", "deny", "expire", "generation"])("rechecks business access between parts on %s", (mode) => {
  const identity = business();
  const id = chat(identity);
  const task = reserve();
  const queue = prepare(task);
  const first = take(DELIVERY_TIME, queue);
  queue.delivered(first, { state: "confirmed", messageId: "10", text: "one" }, base + 1000);
  if (mode === "manual") {
    commit([businessMessage(200, "biz", owner)]);
  }
  if (mode === "rights") {
    commit([rights("biz", false)]);
  }
  if (mode === "delete") {
    commit([{ update_id: ++sequence, deleted_business_messages: { business_connection_id: "biz", chat: { id: 200, type: "private" }, message_ids: [2] } }]);
  }
  if (mode === "pause") {
    storage.setConversationState(id, "idle", base + 5000);
  }
  if (mode === "deny") {
    storage.saveSettings({ conversation_id: id, allow_auto: false, owner_pause: false, tool_policy: policy.tools, retention: {}, style: {} });
  }
  if (mode === "generation") {
    storage.incrementGeneration(id);
  }
  expect(queue.takePart(base + (mode === "expire" ? DAY_MS : 2000), []).part).toBeUndefined();
  expect(storage.getOutbox(task.id).map((part) => part.state)).toEqual(["sent", "cancelled"]);
});

test("generation fence prevents processing and erasure discards a late result and replay", async () => {
  incoming(1);
  storage.incrementGeneration(chat());
  expect(storage.queue(options).reserve(base + 1000, []).task).toBeUndefined();
  incoming(2);
  const gate = Promise.withResolvers<void>();
  const processor = vi.fn<Processor>(async () => {
    await gate.promise;
    return { kind: "reply", texts: ["late"] };
  });
  launch(processor);
  await vi.advanceTimersByTimeAsync(1010);
  storage.clearHistory(chat());
  commit([message(2), message(3)]);
  await vi.advanceTimersByTimeAsync(5);
  expect(processor.mock.calls[0]?.[1].aborted).toBe(true);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(1010);
  expect(storage.history(chat()).map((row) => row.content)).toEqual(["3"]);
  expect(processor).toHaveBeenCalledTimes(2);
  expect(storage.getJob(key(2))?.payload).toEqual({});
  expect(storage.getOutbox(key(2))).toEqual([]);
});

test("sending is not reclaimed after restart or a failed delivery commit", () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  const part = take(DELIVERY_TIME, queue);
  expect(() => queue.delivered(part, { state: "confirmed", messageId: "1", text: "sent" }, base + 1000)).toThrow("UNIQUE");
  restart();
  expect(storage.getOutbox(task.id)[0]?.state).toBe("sending");
  expect(storage.queue(options).takePart(base + DAY_MS, [])).toEqual({});
});

test("graceful shutdown cancels the delay and resumes the next part without regenerating", async () => {
  incoming(1);
  let sent = 0;
  const sendMessage = async (_: unknown, text: string) => ({ message_id: 50 + ++sent, chat: { id: 100 }, text });
  const processor = vi.fn<Processor>(async () => ({ kind: "reply", texts: ["a", "b"] }));
  launch(processor, 1, { ...idle, sendMessage });
  await vi.advanceTimersByTimeAsync(1010);
  await worker?.stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(sent).toBe(1);
  restart();
  launch(processor, 1, { ...idle, sendMessage });
  await vi.advanceTimersByTimeAsync(500);
  expect(processor).toHaveBeenCalledOnce();
  expect(sent).toBe(2);
});

test("gateway keeps polling and serving commands and inline queries during inference, then drains on abort", async () => {
  storage.close();
  const controller = new AbortController();
  const first = Promise.withResolvers<unknown[]>();
  const pending = Promise.withResolvers<unknown[]>();
  const processor = vi.fn<Processor>(async (_, abort) => {
    first.resolve([message(2), message(3, "/start"), { update_id: ++sequence, inline_query: { id: "q", query: "hi", from: owner } }]);
    await new Promise<void>((resolve) => abort.addEventListener("abort", () => resolve(), { once: true }));
    return { kind: "none" };
  });
  const admin = vi.fn();
  const answer = vi.fn();
  const getUpdates = vi
    .fn()
    .mockResolvedValueOnce([message(1)])
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(first.promise)
    .mockReturnValue(pending.promise);
  const environment = { ...validEnvironment, TELEGRAM_OWNER_USER_ID: "100", SQLITE_PATH: path, CONVERSATION_MERGE_WINDOW_MS: "10", CONVERSATION_MERGE_MAX_WAIT_MS: "10" };
  const running = runApplication({
    environment,
    signal: controller.signal,
    processors: { ordinary_text: processor },
    log: () => {},
    transportFactory: () => ({ getMe, getUpdates, sendAdminMessage: admin, answerInlineQuery: answer }),
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(processor).toHaveBeenCalledOnce();
  expect(admin).toHaveBeenCalledOnce();
  expect(answer).toHaveBeenCalledOnce();
  expect(getUpdates).toHaveBeenCalledTimes(4);
  controller.abort();
  pending.resolve([]);
  expect(await running).toBe(0);
  restart();
  expect(storage.history(chat())).toHaveLength(2);
  expect(storage.getJob(key(2))?.status).toBe("queued");
});

test("upgrades populated version 4 with existing delivery, preferences and reaction decisions", () => {
  storage.close();
  const legacy = join(directory, "legacy.sqlite");
  {
    using database = new Database(legacy);
    migrate(database, migrations.slice(0, 4));
    const seed = `
  INSERT INTO conversations(id,bot_id,mode,scope_id,updated_at) VALUES ('c','42','ordinary','100',1);
  INSERT INTO messages(conversation_id,role,source_message_id,content,created_at,turn_id) VALUES ('c','user','7','old',1,'j');
  INSERT INTO jobs(id,conversation_id,generation,type,payload,status,not_before,idempotency_key,created_at,updated_at)
    VALUES ('j','c',0,'ordinary_text','{"message_id":1}','sent',1,'j',1,1);
  INSERT INTO outbox(id,job_id,part,destination,content,state,sent_at,generation)
    VALUES ('o','j',1,'{"bot_id":"42","mode":"ordinary","connection_id":"","scope_id":"100"}','answer','sent',2,0);
  INSERT INTO bot_preferences(bot_id,owner_id,business_all,reactions_enabled,reaction_probability) VALUES ('42','100',0,1,0.5);
  INSERT INTO reaction_decisions(job_id,allowed) VALUES ('j',1);
  INSERT INTO jobs(id,conversation_id,generation,type,payload,status,not_before,idempotency_key,created_at,updated_at)
    VALUES ('next','c',0,'ordinary_text','{}','ready',1,'next',3,3);
  INSERT INTO outbox(id,job_id,part,destination,content,state,generation)
    SELECT 'pending','next',1,destination,'stored','pending',0 FROM outbox WHERE id='o';`;
    database.exec(seed);
  }
  storage = Storage.open(legacy);
  expect(storage.diagnostics().schemaVersion).toBe(10);
  expect(storage.history("c")[0]?.content).toBe("old");
  expect(storage.getJob("j")?.status).toBe("sent");
  expect(storage.getOutbox("j")[0]?.content).toBe("answer");
  expect(storage.getPreferences("42", "100").reactionProbability).toBe(0.5);
  expect(storage.queue(options).takePart(base, []).part?.content).toBe("stored");
  using database = new Database(legacy);
  expect(database.prepare("SELECT * FROM reaction_decisions").all()).toEqual([{ job_id: "j", allowed: 1 }]);
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("a new prohibition before processing or completion prevents output", () => {
  const identity = business();
  const task = reserve();
  const settings = { conversation_id: chat(identity), allow_auto: false, owner_pause: false, tool_policy: policy.tools, style: {}, retention: {} };
  storage.saveSettings(settings);
  prepare(task);
  expect(storage.getJob(task.id)?.status).toBe("cancelled");
  expect(storage.getOutbox(task.id)).toEqual([]);
  incoming(1);
  storage.saveSettings({ ...settings, conversation_id: chat() });
  expect(storage.queue(options).reserve(base + 1000, [])).toEqual({ skip: true });
  expect(storage.getJob(key(1))?.status).toBe("cancelled");
});

test("a claimed source and a zero decision cannot be sent via another path", () => {
  commit([message(1), message(2)]);
  const task = reserve();
  expect(storage.reactionDecision(ordinary, "1", 0, 1)).toBe(true);
  expect(storage.claimOrdinaryReaction(ordinary, "1", 0)).toBe(true);
  const result = validateResult(task, {
    kind: "reply",
    reactions: [
      { messageId: "1", emoji: "👍" },
      { messageId: "2", emoji: "🔥" },
    ],
  });
  const queue = storage.queue({ ...options, policy: { ...policy, reactionProbability: 0 } });
  queue.complete(task, result, base + 1000);
  expect(storage.getOutbox(task.id)).toEqual([]);
  restart();
  expect(storage.reactionDecision(ordinary, "2", 0, 1)).toBe(false);
});

test("invalid or mismatched destinations cannot fall back to another transport", async () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  const part = take(DELIVERY_TIME, queue);
  const sendMessage = vi.fn(async () => ({ message_id: 19, chat: { id: 500 }, text: "elsewhere" }));
  const transport = { ...idle, sendMessage };
  expect(await dispatch(part, transport, signal)).toEqual({ state: "uncertain" });
  const inline = { ...ordinary, mode: "inline" } as const;
  expect(await dispatch({ ...part, destination: inline }, transport, signal)).toEqual({ state: "cancelled" });
  expect(await dispatch({ ...part, destination: { ...inline, reactionTo: "1" } }, transport, signal)).toEqual({ state: "cancelled" });
  expect(sendMessage).toHaveBeenCalledOnce();
});

test.each([
  [403, 1],
  [429, -1],
  [429, 99999],
  [500, 1],
])("handles Telegram %i with retry_after %i without unsafe scheduling", async (code, seconds) => {
  incoming(1);
  const task = reserve();
  const part = take(base + 1000, prepare(task));
  const transport = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, async () =>
    Response.json({ ok: false, error_code: code, parameters: { retry_after: seconds }, description: "private" }),
  );
  expect(await dispatch(part, transport, signal)).toEqual({ state: code === 500 ? "uncertain" : "refused" });
});

test("network abort after calling Telegram preserves uncertainty", async () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  const part = take(DELIVERY_TIME, queue);
  const controller = new AbortController();
  const sendMessage = async () => {
    controller.abort();
    throw new Error("private");
  };
  const result = await dispatch(part, { ...idle, sendMessage }, controller.signal);
  expect(result.state).toBe("uncertain");
  queue.delivered(part, result, base + 1000);
  expect(storage.getJob(task.id)?.status).toBe("uncertain");
});

test("clearing memory during the API request cannot restore private content", () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  const part = take(DELIVERY_TIME, queue);
  storage.clearHistory(chat());
  queue.delivered(part, { state: "confirmed", messageId: "50", text: "late" }, base + 1000);
  expect(storage.history(chat())).toEqual([]);
  expect(storage.getOutbox(task.id).map((row) => row.content)).toEqual(["", ""]);
  expect(storage.getOutbox(task.id)[0]).toMatchObject({ state: "sent", telegram_message_id: "50", sent_at: base + 1000 });
  expect(storage.getJob(task.id)?.status).toBe("cancelled");
});

test("corrupt queued payload does not loop or block the next turn", async () => {
  incoming(1);
  incoming(2, 1100);
  using database = new Database(path);
  database.prepare("UPDATE jobs SET type='inline_text' WHERE id=?").run(key(1));
  const processor = vi.fn<Processor>(async () => ({ kind: "none" }));
  launch(processor);
  await vi.advanceTimersByTimeAsync(1010);
  expect(storage.getJob(key(1))?.status).toBe("dead");
  expect(processor).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("worker storage errors abort polling and report only a safe code", async () => {
  incoming(1);
  storage.close();
  using database = new Database(path);
  const fail = `CREATE TRIGGER broken BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT,'private error'); END`;
  database.exec(fail);
  const error = vi.fn();
  const environment = { ...validEnvironment, TELEGRAM_OWNER_USER_ID: "100", SQLITE_PATH: path };
  const transport: TelegramTransport = {
    getMe,
    getUpdates: ({ timeout }, abort) => (timeout === 0 ? Promise.resolve([]) : new Promise((resolve) => abort.addEventListener("abort", () => resolve([]), { once: true }))),
  };
  const running = runApplication({ environment, processors: { ordinary_text: async () => ({ kind: "none" }) }, log: () => {}, error, transportFactory: () => transport });
  await vi.advanceTimersByTimeAsync(1010);
  expect(await running).toBe(1);
  expect(error.mock.calls).toEqual([["Telegram gateway: queue storage failure"]]);
});

const CONFIRMED = { state: "confirmed", messageId: "91", text: "delivered" } as const;

function take(at = DELIVERY_TIME, queue = storage.queue(options)) {
  const part = queue.takePart(at, []).part;
  if (!part) {
    throw new Error("Expected pending delivery");
  }
  return part;
}

function prepareReactions(texts: string[], targets = ["1"]) {
  const task = reserve();
  const reactions = targets.map((messageId) => ({ messageId, emoji: "👍" }));
  const reply = validateResult(task, { kind: "reply", texts, reactions });

  storage.queue(options).complete(task, reply, DELIVERY_TIME);
  return task;
}

test.each(["global", "user", "zero", "generation", "clear", "source"])("keeps two delivered texts when a reaction is cancelled by %s", (reason) => {
  commit([message(1), message(2)]);
  const task = prepareReactions(["first", "second"], ["2"]);
  const queue = storage.queue(options);
  queue.delivered(take(), CONFIRMED, DELIVERY_TIME);
  queue.delivered(take(DELIVERY_TIME + 500), { ...CONFIRMED, messageId: "92", text: "actual" }, DELIVERY_TIME + 500);

  using database = new Database(path);
  if (reason === "user" || reason === "zero") {
    const save = "INSERT INTO bot_preferences(bot_id,owner_id,business_all,reactions_enabled,reaction_probability) VALUES ('42','100',0,?,?)";
    database.prepare(save).run(Number(reason !== "user"), Number(reason !== "zero"));
  }
  if (reason === "generation") {
    storage.incrementGeneration(chat());
  }
  if (reason === "clear") {
    storage.clearHistory(chat());
  }
  if (reason === "source") {
    database.prepare("DELETE FROM messages WHERE conversation_id=? AND source_message_id='2'").run(chat());
  }

  const updated = storage.queue({ ...options, policy: { ...policy, reactionsEnabled: reason !== "global" } });
  expect(updated.takePart(DELIVERY_TIME + 500, []).part).toBeUndefined();
  expect(storage.getJob(task.id)?.status).toBe("sent");
  expect(storage.getJob(key(2))?.status).toBe("sent");
  expect(storage.getOutbox(task.id)).toMatchObject([
    { part: 1, state: "sent", telegram_message_id: "91", sent_at: DELIVERY_TIME, content: reason === "clear" ? "" : "delivered" },
    { part: 2, state: "sent", telegram_message_id: "92", sent_at: DELIVERY_TIME + 500, content: reason === "clear" ? "" : "actual" },
    { part: 3, state: "cancelled", attempts: 0 },
  ]);
});

test.each(["refused", "uncertain", "cancelled"] as const)("text stays sent after an optional reaction is %s", async (state) => {
  commit([message(1), message(2), message(3)]);
  const task = prepareReactions(["text"], ["1", "2", "3"]);
  const queue = storage.queue(options);
  queue.delivered(take(), CONFIRMED, DELIVERY_TIME);
  queue.delivered(take(), { state: "confirmed", messageId: null }, DELIVERY_TIME);

  const part = take();
  const setMessageReaction = vi.fn(async () => {
    if (state === "uncertain") {
      throw new Error("network");
    }
    return false;
  });
  const result = await dispatch(part, { ...idle, setMessageReaction }, state === "cancelled" ? AbortSignal.abort() : signal);
  expect(result.state).toBe(state);
  queue.delivered(part, result, DELIVERY_TIME);
  restart();

  const errors = { refused: "reaction_refused", uncertain: "reaction_uncertain", cancelled: null };
  expect(storage.getJob(task.id)).toMatchObject({ status: "sent", error_code: errors[state] });
  expect(storage.getOutbox(task.id).map((row) => row.state)).toEqual(["sent", "sent", state === "uncertain" ? "uncertain" : "cancelled", "cancelled"]);
  expect(storage.queue(options).takePart(base + DAY_MS, []).part).toBeUndefined();
  expect(storage.claimOrdinaryReaction(ordinary, "2", 0)).toBe(false);
  incoming(4, 2000);
  expect(reserve(3000).id).toBe(key(4));
});

test.each([1, 3])("manual reply in flight preserves the confirmed part of %i without reviving history", async (count) => {
  const identity = business();
  const task = reserve();
  const texts = Array.from({ length: count }, (_, index) => String(index));
  const queue = prepare(task, texts);
  const first = take();
  const response = Promise.withResolvers<unknown>();
  const sendMessage = vi.fn(() => response.promise);
  const sending = dispatch(first, { ...idle, sendMessage }, signal);
  commit([businessMessage(200, "biz", owner)]);
  response.resolve({ chat: { id: 200 }, business_connection_id: "biz", message_id: 91, text: "delivered" });
  queue.delivered(first, await sending, DELIVERY_TIME + 5);
  restart();

  expect(storage.getJob(task.id)?.status).toBe(count === 1 ? "sent" : "cancelled");
  const rows = storage.getOutbox(task.id);
  expect(rows[0]).toMatchObject({ state: "sent", sent_at: DELIVERY_TIME + 5, telegram_message_id: "91", content: "delivered" });
  expect(rows.slice(1).map((row) => row.state)).toEqual(Array(count - 1).fill("cancelled"));
  expect(storage.history(chat(identity)).map((row) => row.role)).toEqual(["user"]);
  expect(storage.queue(options).takePart(base + DAY_MS, []).part).toBeUndefined();
  expect(sendMessage).toHaveBeenCalledOnce();
});

test.each(["refused", "uncertain", "cancelled"] as const)("preserves the full first receipt after %s on the second text", (state) => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task, ["one", "two", "three"]);
  queue.delivered(take(), CONFIRMED, DELIVERY_TIME);
  const first = storage.getOutbox(task.id)[0];
  queue.delivered(take(DELIVERY_TIME + 500), { state }, DELIVERY_TIME + 510);
  restart();

  const statuses = { refused: "dead", uncertain: "uncertain", cancelled: "cancelled" };
  expect(storage.getJob(task.id)?.status).toBe(statuses[state]);
  expect(storage.getOutbox(task.id)[0]).toEqual(first);
  expect(storage.history(chat()).at(-1)).toMatchObject({ content: "delivered", turn_id: task.id });
  expect(storage.queue(options).takePart(base + DAY_MS, []).part).toBeUndefined();
});

test.each(["confirmed", "refused", "uncertain", "cancelled"] as const)("reaction only uses its own delivery result %s", (state) => {
  incoming(1);
  const task = prepareReactions([]);
  const result = state === "confirmed" ? { state, messageId: null } : { state };
  storage.queue(options).delivered(take(), result, DELIVERY_TIME);
  const statuses = { confirmed: "sent", refused: "dead", uncertain: "uncertain", cancelled: "cancelled" };
  expect(storage.getJob(task.id)?.status).toBe(statuses[state]);
  expect(storage.history(chat())).toHaveLength(1);
  expect(storage.queue(options).takePart(base + DAY_MS, []).part).toBeUndefined();
});

test.each(["none", "handoff", "probability"])("terminal processing result %s never schedules delivery or a direct reaction", (kind) => {
  incoming(1);
  const task = reserve();
  const queue = storage.queue({ ...options, policy: { ...policy, reactionProbability: 0 } });
  const result = kind === "probability" ? { kind: "reply", reactions: [{ messageId: "1", emoji: "🔥" }] } : { kind };
  queue.complete(task, validateResult(task, result), DELIVERY_TIME);
  restart();
  const outcome = kind === "handoff" ? "handoff" : "none";
  expect(storage.getJob(task.id)).toMatchObject({ status: "ready", outcome, error_code: null });
  expect(storage.getOutbox(task.id)).toEqual([]);
  expect(storage.reactionDecision(ordinary, "1", 0, 1)).toBe(false);
  const restored = storage.queue(options);
  expect(restored.takePart(DELIVERY_TIME, []).part).toBeUndefined();
  incoming(2, 2000);
  expect(reserve(3000).id).toBe(key(2));
});

test("cancellation before the first send suppresses all text and reactions", () => {
  incoming(1);
  const task = prepareReactions(["a", "b"]);
  storage.incrementGeneration(chat());
  expect(storage.getJob(task.id)?.status).toBe("cancelled");
  expect(storage.getOutbox(task.id).map((row) => row.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(storage.queue(options).takePart(base + DAY_MS, []).part).toBeUndefined();
});

test("uses exact delays for one character and the upper bound, then sends reactions immediately", () => {
  incoming(1);
  const task = prepareReactions(["first", "b", "x".repeat(150)]);
  const queue = storage.queue(options);
  queue.delivered(take(), CONFIRMED, DELIVERY_TIME);
  const secondAt = DELIVERY_TIME + 312;
  expect(queue.takePart(secondAt - 1, [])).toEqual({ at: secondAt });
  queue.delivered(take(secondAt), { ...CONFIRMED, messageId: "92", text: "b" }, secondAt);
  const thirdAt = secondAt + 2000;
  expect(queue.takePart(thirdAt - 1, [])).toEqual({ at: thirdAt });
  queue.delivered(take(thirdAt), { ...CONFIRMED, messageId: "93", text: "third" }, thirdAt);
  queue.delivered(take(thirdAt), { state: "confirmed", messageId: null }, thirdAt);
  expect(storage.getOutbox(task.id).map((row) => row.sent_at)).toEqual([DELIVERY_TIME, secondAt, thirdAt, thirdAt]);
  expect(storage.getJob(task.id)?.status).toBe("sent");
});

test.each(["confirmed", "uncertain"] as const)("clearing an in-flight optional reaction keeps the text receipt when the reaction is %s", (state) => {
  incoming(1);
  const task = prepareReactions(["private"]);
  const queue = storage.queue(options);
  queue.delivered(take(), CONFIRMED, DELIVERY_TIME);
  const reaction = take();
  storage.clearHistory(chat());
  const result = state === "confirmed" ? { state, messageId: null } : { state };
  queue.delivered(reaction, result, DELIVERY_TIME + 1);
  restart();

  expect(storage.getJob(task.id)).toMatchObject({ status: "sent", outcome: "reply", payload: {} });
  expect(storage.history(chat())).toEqual([]);
  expect(storage.getOutbox(task.id)).toMatchObject([
    { state: "sent", content: "", telegram_message_id: "91", sent_at: DELIVERY_TIME },
    { state: state === "confirmed" ? "sent" : "uncertain", content: "", attempts: 1 },
  ]);
  expect(storage.queue(options).takePart(base + DAY_MS, []).part).toBeUndefined();
});

test("invalid text destination stops subsequent parts without declaring success", () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task, ["one", "two", "three"]);
  queue.delivered(take(), CONFIRMED, DELIVERY_TIME);
  using database = new Database(path);
  const redirect = "UPDATE outbox SET destination=json_set(destination,'$.scope_id','999') WHERE job_id=? AND part=2";
  database.prepare(redirect).run(task.id);
  expect(queue.takePart(DELIVERY_TIME + 500, []).part).toBeUndefined();
  expect(queue.takePart(DELIVERY_TIME + 501, []).part).toBeUndefined();
  expect(storage.getJob(task.id)?.status).toBe("cancelled");
  expect(storage.getOutbox(task.id).map((row) => row.state)).toEqual(["sent", "cancelled", "cancelled"]);
});

function peerText(text: string) {
  const update = businessMessage();
  update.business_message.text = text;
  update.business_message.date = Math.floor(Date.now() / 1000);
  return update;
}

test("business acknowledgements wind down, close and stay silent until a real question", async () => {
  const identity = business();
  const state = () => storage.getConversation(identity)?.state;
  expect(state()).toBe("idle");
  const first = reserve();
  expect(state()).toBe("active");
  storage.queue(options).complete(first, validateResult(first, { kind: "none" }), base + 1000);
  const processor = vi.fn<Processor>(async () => ({ kind: "none" }));
  const sendTyping = vi.fn();
  launch(processor, 1, { ...idle, sendTyping });
  for (const [text, expected] of [
    ["Спасибо!", "winding_down"],
    ["Хорошо, понял", "closed"],
    ["До свидания.", "closed"],
  ] as const) {
    commit([peerText(text)]);
    await vi.advanceTimersByTimeAsync(1010);
    expect(state()).toBe(expected);
  }
  await vi.advanceTimersByTimeAsync(DAY_MS);
  expect(processor).not.toHaveBeenCalled();
  expect(sendTyping).not.toHaveBeenCalled();
  commit([peerText("Спасибо, а как это настроить?")]);
  await vi.advanceTimersByTimeAsync(1010);
  expect(processor).toHaveBeenCalledOnce();
  expect(state()).toBe("active");
  expect(sendTyping).not.toHaveBeenCalled();
});

test("ordinary requests reopen, validate intent and preserve state across restart", () => {
  incoming(1);
  const task = reserve();
  expect(() => validateResult(task, { kind: "none", intent: "invalid" })).toThrow();
  expect(() => validateResult(task, { kind: "handoff", intent: "close" })).toThrow();
  storage.queue(options).complete(task, validateResult(task, { kind: "none", intent: "wind_down" }), base + 1000);
  restart();
  expect(storage.getConversation(ordinary)?.state).toBe("winding_down");
  commit([message(2, "Хорошо, понял. А ещё вопрос")]);
  const second = reserve();
  expect(second.conversation.state).toBe("active");
  storage.queue(options).complete(second, validateResult(second, { kind: "none", intent: "close" }), base + 1000);
  expect(storage.getConversation(ordinary)?.state).toBe("closed");
  commit([message(3, "Спасибо!")]);
  expect(reserve().conversation.state).toBe("active");
});

test.each(["confirmed", "uncertain", "refused"] as const)("deferred close across restart with final delivery %s", (state) => {
  const identity = business();
  const task = reserve();
  const output = validateResult(task, { kind: "reply", texts: ["one", "two"], intent: "close" });
  storage.queue(options).complete(task, output, base + 1000);
  restart();
  const queue = storage.queue(options);
  const first = take(DELIVERY_TIME, queue);
  queue.delivered(first, { state: "confirmed", messageId: "22", text: "one" }, base + 1000);
  expect(storage.getConversation(identity)?.state).toBe("active");
  commit([peerText("Next question")]);
  const second = take(base + 2000, queue);
  queue.delivered(second, { state, messageId: "23", text: "two" }, base + 2000);
  expect(storage.getConversation(identity)?.state).toBe(state === "confirmed" ? "closed" : "active");
  expect(storage.getOutbox(task.id)[0]?.state).toBe("sent");
  if (state === "confirmed") {
    expect(reserve(3000)).toMatchObject({ messages: [{ text: "Next question" }], conversation: { state: "active" } });
  }
});

test("manual pause survives restart, rejects replay and late inputs and isolates connections", () => {
  const identity = business();
  const other = business(200, "other");
  const manual = businessMessage(200, "biz", owner);
  commit([manual]);
  restart();
  const paused = { generation: 1, manual_until: base + 300000 };
  expect(storage.getConversation(identity)).toMatchObject(paused);
  expect(storage.getConversation(other)).toMatchObject({ generation: 0, manual_until: null });
  expect(storage.businessReplyAllowed(identity, "100", base)).toBe(false);
  vi.setSystemTime(base + 90000);
  const ignored = peerText("ignored");
  commit([{ ...manual, update_id: ++sequence }]);
  commit([{ ...ignored, update_id: ++sequence }]);
  expect(storage.getConversation(identity)).toMatchObject(paused);
  vi.setSystemTime(base + 301000);
  commit([{ ...ignored, update_id: ++sequence }, businessMessage(200, "biz", owner), businessMessage()]);
  expect(storage.history(chat(identity))).toHaveLength(1);
  expect(storage.getConversation(identity)).toMatchObject(paused);
  const sibling = reserve(301000);
  expect(sibling.conversation.id).toBe(chat(other));
  const queue = storage.queue(options);
  queue.complete(sibling, validateResult(sibling, { kind: "none" }), Date.now());
  expect(queue.reserve(Date.now(), []).task).toBeUndefined();
  commit([peerText("new")]);
  expect(reserve(302000)).toMatchObject({ messages: [{ text: "new" }] });
});

test.each(["pause", "deny"])("temporary expiry respects persistent %s", (mode) => {
  const identity = business();
  commit([businessMessage(200, "biz", owner)]);
  storage.saveSettings({ conversation_id: chat(identity), owner_pause: mode === "pause", allow_auto: mode !== "deny", tool_policy: policy.tools, style: {}, retention: {} });
  vi.setSystemTime(base + 301000);
  commit([peerText("blocked")]);
  expect(storage.history(chat(identity))).toHaveLength(1);
  expect(storage.queue(options).reserve(base + 302000, []).task).toBeUndefined();
});

test("business handoff preserves outcome and cancels waiting work with configured pause", () => {
  storage.close();
  storage = Storage.open(path, 10, { mergeWindowMs: 1000, mergeMaxWaitMs: 5000, manualPauseMs: 60000 });
  const identity = business();
  const task = reserve();
  vi.setSystemTime(base + 6000);
  const next = peerText("follow-up");
  commit([next]);
  storage.queue(options).complete(task, validateResult(task, { kind: "handoff" }), Date.now());
  expect(storage.getConversation(identity)).toMatchObject({ generation: 1, manual_until: base + 66000 });
  expect(storage.getJob(task.id)).toMatchObject({ status: "ready", outcome: "handoff" });
  expect(storage.getJob(JSON.stringify([chat(identity), String(next.business_message.message_id)]))?.status).toBe("cancelled");
  expect(storage.getOutbox(task.id)).toEqual([]);
  expect(storage.claimOrdinaryReaction(identity, "2", 0)).toBe(false);
  restart();
  vi.setSystemTime(base + 400000);
  const saved = storage.getSettings(chat(identity));
  if (!saved) {
    throw Error("settings");
  }
  expect(saved.allow_auto).toBe(false);
  commit([peerText("later")]);
  expect(storage.queue(options).reserve(Date.now() + 6000, []).task).toBeUndefined();
  const notices = storage.queue(options).notifications;
  expect(notices.take(Date.now(), []).notice).toMatchObject({ reason: "handoff", count: 1, target: "100", peer: "200" });
  restart();
  const recovered = storage.queue(options).notifications;
  expect(recovered.recover(Date.now())).toBe(1);
  expect(recovered.take(Date.now() + 60000, []).notice).toBeUndefined();
  storage.saveSettings({ ...saved, allow_auto: true });
  commit([peerText("back")]);
  expect(storage.queue(options).reserve(Date.now() + 6000, []).task).toBeDefined();
});

test("old attempt cannot write after a durable regroup, even within the same generation", () => {
  incoming(1);
  expect(storage.reactionDecision(ordinary, "1", 0, 0)).toBe(false);
  const old = reserve();
  incoming(2, 1100);
  restart();
  const current = reserve(2100);
  expect(current).toMatchObject({ id: old.id, attempt: 2, messages: [{ messageId: "1" }, { messageId: "2" }] });
  expect(storage.reactionDecision(ordinary, "1", 0, 1)).toBe(false);
  const queue = storage.queue(options);
  queue.complete(old, validateResult(old, { kind: "none", intent: "close" }), base + 2100);
  prepare(old, ["obsolete"], 2100);
  expect(storage.getOutbox(old.id)).toEqual([]);
  expect(storage.getConversation(ordinary)?.state).toBe("active");
  expect(queue.isCurrent(current, base + 2100)).toBe(true);
  prepare(current, ["valid"], 2100);
  expect(storage.getOutbox(old.id).map((part) => part.content)).toEqual(["valid"]);
});

test("regroup aborts once, stops typing, and waits for a processor ignoring abort", async () => {
  incoming(1);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const sendTyping = vi.fn(async () => true);
  const processor = vi.fn<Processor>(async (task) => {
    if (task.attempt === 2) {
      await second.promise;
      return { kind: "none" };
    }
    await first.promise;
    return { kind: "reply", texts: ["obsolete"] };
  });
  launch(processor, 2, { ...idle, sendTyping });
  await vi.advanceTimersByTimeAsync(1600);
  commit([message(2)]);
  await vi.advanceTimersByTimeAsync(5000);
  const aborted = processor.mock.calls[0]?.[1].aborted;
  const count = processor.mock.calls.length;
  first.resolve();
  await vi.advanceTimersByTimeAsync(10);
  commit([message(3)]);
  await vi.advanceTimersByTimeAsync(10);
  second.resolve();
  await vi.advanceTimersByTimeAsync(10);
  expect(aborted).toBe(true);
  expect(count).toBe(1);
  expect(sendTyping).toHaveBeenCalledOnce();
  expect(processor.mock.calls[1]?.[0]).toMatchObject({ attempt: 2, messages: [{ text: "1" }, { text: "2" }] });
  expect(storage.getOutbox(key(1))).toEqual([]);
  expect(storage.getJob(key(3))?.status).toBe("queued");
});

test("second running attempt, command and direct reaction each prevent further regrouping", () => {
  incoming(1);
  const old = reserve();
  incoming(2, 1100);
  const current = reserve(2100);
  incoming(3, 2200);
  expect(current.id).toBe(old.id);
  const queue = storage.queue(options);
  expect(queue.isCurrent(current, Date.now())).toBe(true);
  queue.complete(current, validateResult(current, { kind: "none" }), Date.now());
  commit([message(4, "/settings"), message(5)]);
  const separate = reserve(3200);
  expect(separate).toMatchObject({ messages: [{ text: "3" }] });
  queue.complete(separate, validateResult(separate, { kind: "none" }), base + 3200);
  const last = reserve(3200);
  expect(storage.reactionDecision(ordinary, "5", 0, 1)).toBe(true);
  expect(storage.claimOrdinaryReaction(ordinary, "5", 0)).toBe(true);
  incoming(6, 3300);
  expect(queue.isCurrent(last, Date.now())).toBe(true);
});

test.each(["none", "handoff", "reply", "error"] as const)("ordinary typing starts after 500 ms and repeats every four seconds until %s", async (kind) => {
  incoming(1);
  const gate = Promise.withResolvers<void>();
  let started = 0;
  const times: number[] = [];
  const sendTyping = vi.fn(async () => {
    times.push(Date.now());
    return true;
  });
  const sendMessage = vi.fn(async () => ({ message_id: 8, chat: { id: 100 }, text: "ok" }));
  launch(
    async () => {
      started = Date.now();
      await gate.promise;
      if (kind === "error") {
        throw new Error("failed");
      }
      if (kind === "reply") {
        return { kind, texts: ["ok"] };
      }
      return { kind };
    },
    1,
    { ...idle, sendTyping, sendMessage },
  );
  await vi.advanceTimersByTimeAsync(5600);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(9000);
  expect(times).toEqual([started + 500, started + 4500]);
  expect(sendTyping).toHaveBeenCalledWith({ mode: "ordinary", chatId: "100" }, expect.anything());
  expect(sendMessage).toHaveBeenCalledTimes(Number(kind === "reply"));
  expect(storage.getConversation(ordinary)?.manual_until).toBeNull();
  if (kind === "error") {
    expect(storage.getJob(key(1))?.status).toBe("dead");
  }
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["manual", "rights", "generation", "clear", "deny", "shutdown"] as const)("business typing and processor abort on %s", async (reason) => {
  const identity = business();
  const sendTyping = vi.fn(async () => true);
  const processor = vi.fn<Processor>(async (_, signal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { kind: "reply", texts: ["old"], intent: "close" };
  });
  launch(processor, 1, { ...idle, sendTyping });
  await vi.advanceTimersByTimeAsync(1600);
  if (reason === "manual") {
    commit([businessMessage(200, "biz", owner), peerText("ignored")]);
  }
  if (reason === "rights") {
    commit([rights("biz", false)]);
  }
  if (reason === "generation") {
    storage.incrementGeneration(chat(identity));
  }
  if (reason === "clear") {
    storage.clearHistory(chat(identity));
  }
  if (reason === "deny") {
    storage.saveSettings({ conversation_id: chat(identity), allow_auto: false, owner_pause: false, tool_policy: policy.tools, style: {}, retention: {} });
  }
  if (reason === "shutdown") {
    await worker?.stop();
  }
  worker?.wake();
  await vi.advanceTimersByTimeAsync(9000);
  expect(sendTyping).toHaveBeenCalledExactlyOnceWith({ mode: "business", chatId: "200", connectionId: "biz" }, expect.anything());
  expect(processor).toHaveBeenCalledOnce();
  expect(processor.mock.calls[0]?.[1].aborted).toBe(true);
  expect(storage.getConversation(identity)?.state).toBe("active");
  expect(storage.getOutbox(JSON.stringify([chat(identity), "2"]))).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["timeout", "429", "refused", "network"] as const)("typing %s does not interfere with confirmed replies", async (reason) => {
  incoming(1);
  const gate = Promise.withResolvers<void>();
  let started = 0;
  const times: number[] = [];
  let timedOut = false;
  const sendTyping = vi.fn(async (_, signal: AbortSignal) => {
    times.push(Date.now());
    if (reason === "timeout") {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      timedOut = Date.now() === started + 3500;
      return true;
    }
    if (reason === "network") {
      throw new Error("unavailable");
    }
    throw new DeliveryRefusal(reason === "429" ? 7000 : undefined);
  });
  const sendMessage = vi.fn(async () => ({ message_id: 8, chat: { id: 100 }, text: "ok" }));
  launch(
    async () => {
      started = Date.now();
      await gate.promise;
      return { kind: "reply", texts: ["ok"] };
    },
    1,
    { ...idle, sendTyping, sendMessage },
  );
  await vi.advanceTimersByTimeAsync(9000);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10000);
  expect(times).toEqual(reason === "429" ? [started + 500, started + 7500] : [started + 500]);
  expect(timedOut).toBe(reason === "timeout");
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(storage.getJob(key(1))?.status).toBe("sent");
  expect(vi.getTimerCount()).toBe(0);
});

test("grammY sends only valid private typing actions with the matching business connection", async () => {
  const calls: unknown[] = [];
  const transport = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, async (url, init) => {
    calls.push([String(url).split("/").at(-1), JSON.parse((init as { body: string }).body)]);
    return Response.json({ ok: true, result: true });
  });
  await transport.sendTyping({ mode: "ordinary", chatId: "100" }, signal);
  await transport.sendTyping({ mode: "business", chatId: "200", connectionId: "biz" }, signal);
  await expect(transport.sendTyping({ mode: "ordinary", chatId: "-1" }, signal)).rejects.toThrow();
  await expect(transport.sendTyping({ mode: "business", chatId: "200", connectionId: "" }, signal)).rejects.toThrow();
  expect(calls).toEqual([
    ["sendChatAction", { chat_id: "100", action: "typing" }],
    ["sendChatAction", { chat_id: "200", action: "typing", business_connection_id: "biz" }],
  ]);
});

test("slow Inline generation and an instant ordinary response never type", async () => {
  const [query] = commit([{ update_id: ++sequence, inline_query: { id: "q", from: owner, query: "query" } }]);
  if (query?.effect?.kind !== "inline_query") {
    throw new Error("missing query");
  }
  commit([{ update_id: ++sequence, chosen_inline_result: { from: owner, result_id: query.effect.resultId, inline_message_id: "target", query: "query" } }, message(3)]);
  const sendTyping = vi.fn();
  const processor = vi.fn<Processor>(async (task) => {
    if (task.type === "inline_text") {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return { kind: "none" };
  });
  launch(processor, 2, { ...idle, sendTyping });
  await vi.advanceTimersByTimeAsync(3000);
  expect(processor).toHaveBeenCalledTimes(2);
  expect(sendTyping).not.toHaveBeenCalled();
});

test("an uncooperative typing transport cannot hold the heavy slot or overlap another pulse", async () => {
  incoming(1);
  const pending = Promise.withResolvers<boolean>();
  const sendTyping = vi.fn(() => pending.promise);
  const processor = vi.fn<Processor>(async () => {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    return { kind: "none" };
  });
  launch(processor, 1, { ...idle, sendTyping });
  await vi.advanceTimersByTimeAsync(7100);
  commit([message(2)]);
  await vi.advanceTimersByTimeAsync(8000);
  pending.resolve(true);
  await worker?.stop();
  expect(processor).toHaveBeenCalledTimes(2);
  expect(sendTyping).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("a business command separates groups and mixed acknowledgements never hide a question", () => {
  const identity = business();
  const first = reserve();
  const queue = storage.queue(options);
  queue.complete(first, validateResult(first, { kind: "none", intent: "close" }), base + 1000);
  vi.setSystemTime(base + 1500);
  commit([peerText("Спасибо!"), peerText("/settings"), peerText("Спасибо!"), peerText("Хорошо, понял. А ещё вопрос")]);
  expect(queue.reserve(base + 2500, []).skip).toBe(true);
  expect(storage.getConversation(identity)?.state).toBe("closed");
  expect(reserve(2500)).toMatchObject({ messages: [{ text: "Спасибо!" }, { text: "Хорошо, понял. А ещё вопрос" }], conversation: { state: "active" } });
});

test("manual intervention before discovery prevents immediate global processing", () => {
  commit([rights("biz", true), businessMessage(200, "biz", owner)]);
  const identity = { ...ordinary, mode: "business", scope_id: "200", connection_id: "biz" } as const;
  const id = chat(identity);
  storage.saveSettings({ conversation_id: id, allow_auto: true, owner_pause: false, tool_policy: policy.tools, style: {}, retention: {} });
  commit([peerText("ignore")]);
  expect(storage.history(id)).toEqual([]);
  expect(storage.getConversation(identity)?.manual_until).toBe(base + 300000);
});

test("pending close is ignored after a manual reply even on late confirmation", () => {
  const identity = business();
  const task = reserve();
  const queue = storage.queue(options);
  queue.complete(task, validateResult(task, { kind: "reply", texts: ["done"], intent: "close" }), base + 1000);
  const part = take();
  commit([businessMessage(200, "biz", owner)]);
  queue.delivered(part, CONFIRMED, DELIVERY_TIME);
  expect(storage.getJob(task.id)?.status).toBe("sent");
  expect(storage.getConversation(identity)).toMatchObject({ generation: 1, state: "active" });
});

test("blocked ordinary processing cannot be regrouped or claimed directly", () => {
  incoming(1);
  const task = reserve();
  storage.saveSettings({ conversation_id: chat(), allow_auto: false, owner_pause: false, tool_policy: policy.tools, style: {}, retention: {} });
  incoming(2, 1100);
  expect(storage.getJob(task.id)?.status).toBe("running");
  expect(storage.queue(options).isCurrent(task, Date.now())).toBe(false);
  storage.saveSettings({ conversation_id: chat(), allow_auto: true, owner_pause: false, tool_policy: policy.tools, style: {}, retention: {} });
  expect(storage.reactionDecision(ordinary, "2", 0, 1)).toBe(true);
  storage.setConversationState(chat(), "active", base + 6000);
  expect(storage.claimOrdinaryReaction(ordinary, "2", 0)).toBe(false);
});

test("a delayed business message beyond the reply window never restarts an active attempt", () => {
  business();
  const task = reserve();
  const late = businessMessage();
  late.business_message.date -= DAY_MS / 1000;
  vi.setSystemTime(base + 1100);
  commit([late]);
  expect(storage.getJob(task.id)?.status).toBe("running");
  expect(storage.queue(options).isCurrent(task, Date.now())).toBe(true);
});

test("typing rate limit carries over to the next task and a false result stops refreshes", async () => {
  incoming(1);
  const times: number[] = [];
  const sendTyping = async () => {
    times.push(Date.now());
    if (times.length === 1) {
      throw new DeliveryRefusal(8000);
    }
    return false;
  };
  launch(
    async (task) => {
      await new Promise((resolve) => setTimeout(resolve, task.id === key(1) ? 1000 : 15000));
      return { kind: "none" };
    },
    1,
    { ...idle, sendTyping },
  );
  await vi.advanceTimersByTimeAsync(2100);
  commit([message(2)]);
  await vi.advanceTimersByTimeAsync(20000);
  expect(times).toHaveLength(2);
  expect(times[1]).toBe(Number(times[0]) + 8000);
  expect(vi.getTimerCount()).toBe(0);
});

test.each([true, false])("reaction-only intent requires all receipts, missing first source: %s", (missing) => {
  commit([message(1), message(2)]);
  const task = reserve();
  const reactions = ["1", "2"].map((messageId) => ({ messageId, emoji: "👍" }));
  const queue = storage.queue(options);
  queue.complete(task, validateResult(task, { kind: "reply", reactions, intent: "close" }), DELIVERY_TIME);
  if (missing) {
    using database = new Database(path);
    database.prepare("DELETE FROM messages WHERE conversation_id=? AND source_message_id='1'").run(chat());
    expect(queue.takePart(DELIVERY_TIME, []).skip).toBe(true);
  } else {
    queue.delivered(take(), { state: "confirmed", messageId: null }, DELIVERY_TIME);
  }
  expect(storage.getConversation(ordinary)?.state).toBe("active");
  queue.delivered(take(), { state: "confirmed", messageId: null }, DELIVERY_TIME);
  expect(storage.getJob(task.id)?.status).toBe(missing ? "cancelled" : "sent");
  expect(storage.getConversation(ordinary)?.state).toBe(missing ? "active" : "closed");
});

function chooseInlineResult() {
  const [query] = commit([{ update_id: ++sequence, inline_query: { id: "q", from: owner, query: "query" } }]);
  if (query?.effect?.kind !== "inline_query") {
    throw new Error("missing query");
  }
  commit([{ update_id: ++sequence, chosen_inline_result: { from: owner, result_id: query.effect.resultId, inline_message_id: "target", query: "query" } }]);
}

function notices() {
  using database = new Database(path);
  return database.prepare("SELECT reason,state,attempts,batch FROM notifications ORDER BY rowid").all();
}

const adminReceipt = { message_id: 99, chat: { id: 100, type: "private" } };

test("only an expired idle leader can restore its original turn and attempts", () => {
  commit([message(1), message(2)]);
  const task = reserve();
  restart();
  const queue = storage.queue(options);
  const expires = DELIVERY_TIME + 300000;
  expect(queue.recover(expires - 1, [])).toEqual({ at: expires });
  expect(queue.recover(expires, [chat()])).toEqual({});
  expect(storage.queue({ ...options, botId: "77" }).recover(expires, [])).toEqual({});
  expect(queue.recover(expires, []).status).toBe("queued");
  expect(queue.recover(expires, [])).toEqual({});
  for (const id of [1, 2]) {
    expect(storage.getJob(key(id))).toMatchObject({ attempt: 1, status: "queued", lease_until: null, not_before: expires + 2000 });
  }
  expect(queue.reserve(expires + 1999, []).task).toBeUndefined();
  const next = queue.reserve(expires + 2000, []).task;
  expect(next).toMatchObject({ ...task, attempt: 2 });
  queue.complete(task, validateResult(task, { kind: "reply", texts: ["late"] }), expires + 2001);
  expect(storage.getOutbox(task.id)).toEqual([]);
});

test.each([JOB_ERROR.TEMPORARY, JOB_ERROR.UNAVAILABLE, JOB_ERROR.TIMEOUT])("persists %s delays and exhausts exactly three starts", async (code) => {
  commit([message(1), message(2)]);
  const sendAdminMessage = vi.fn(async () => adminReceipt);
  const processor = vi.fn<Processor>(async () => {
    throw new ProcessorFailure(code);
  });
  launch(processor, 1, { ...idle, sendAdminMessage });
  await vi.advanceTimersByTimeAsync(1010);
  expect(storage.getJob(key(1))).toMatchObject({ attempt: 1, error_code: code, not_before: base + 3001 });
  expect(vi.getTimerCount()).toBe(1);
  await worker?.stop();
  restart();
  launch(processor, 1, { ...idle, sendAdminMessage });
  await vi.advanceTimersByTimeAsync(1989);
  expect(processor).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(8000);
  expect(processor).toHaveBeenCalledTimes(2);
  expect(notices()).toEqual([]);
  await vi.advanceTimersByTimeAsync(30);
  expect(processor.mock.calls.map(([task]) => task.attempt)).toEqual([1, 2, 3]);
  expect(storage.getJob(key(2))).toMatchObject({ attempt: 3, error_code: "exhausted", status: "dead" });
  expect(sendAdminMessage).toHaveBeenCalledExactlyOnceWith("100", expect.stringContaining("Попробуйте"), { inline_keyboard: [] }, expect.anything());
  expect(notices()).toMatchObject([{ state: "sent", attempts: 1 }]);
  expect(storage.history(chat())).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("timeout stops typing but a stubborn processor owns its slot beyond lease", async () => {
  incoming(1);
  const gate = Promise.withResolvers<void>();
  const sendTyping = vi.fn(async () => true);
  const processor = vi.fn<Processor>(async () => {
    await gate.promise;
    return { kind: "reply", texts: ["late"] };
  });
  worker = startQueue({
    ...options,
    storage,
    transport: { ...idle, sendTyping },
    processors: { ordinary_text: processor },
    processorTimeoutMs: 600,
    maxHeavyOperations: 1,
    signal,
    now: Date.now,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(1700);
  expect(processor.mock.calls[0]?.[1].aborted).toBe(true);
  expect(storage.getJob(key(1))).toMatchObject({ error_code: "timeout", status: "running" });
  commit([message(2)]);
  await vi.advanceTimersByTimeAsync(310000);
  worker.wake();
  await vi.advanceTimersByTimeAsync(5);
  expect(sendTyping).toHaveBeenCalledOnce();
  expect(processor).toHaveBeenCalledOnce();
  let finished = false;
  const stopping = worker.stop().then(() => {
    finished = true;
  });
  await vi.advanceTimersByTimeAsync(5);
  expect(finished).toBe(false);
  gate.resolve();
  await stopping;
  expect(storage.getOutbox(key(1))).toEqual([]);
  expect(storage.getJob(key(1))?.status).toBe("queued");
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["manual", "generation", "rights", "clear"] as const)("invalidates a delayed retry on %s", (reason) => {
  const identity = business();
  const task = reserve();
  storage.queue(options).complete(task, undefined, DELIVERY_TIME, false, JOB_ERROR.TEMPORARY);
  vi.setSystemTime(base + 301000);
  if (reason === "manual") {
    commit([businessMessage(200, "biz", owner)]);
  }
  if (reason === "generation") {
    storage.incrementGeneration(chat(identity));
  }
  if (reason === "rights") {
    commit([rights("biz", false)]);
  }
  if (reason === "clear") {
    storage.clearHistory(chat(identity));
  }
  restart();
  expect(storage.getJob(task.id)?.status).toBe("cancelled");
  expect(storage.queue(options).reserve(Date.now(), [])).toEqual({});
  expect(notices()).toEqual([]);
});

test("retry seals a turn and a previous remerge consumes one start", () => {
  incoming(1);
  const old = reserve();
  incoming(2, 1100);
  const next = reserve(2100);
  expect(next.attempt).toBe(2);
  const queue = storage.queue(options);
  queue.complete(next, undefined, base + 2100, false, JOB_ERROR.TEMPORARY);
  incoming(3, 2200);
  expect(storage.getJob(old.id)?.not_before).toBe(base + 10100);
  const last = reserve(10100);
  expect(last).toMatchObject({ attempt: 3, messages: [{ messageId: "1" }, { messageId: "2" }] });
  queue.complete(last, undefined, base + 10100, false, JOB_ERROR.TEMPORARY);
  expect(reserve(10101).id).toBe(key(3));
});

test("an interrupted text stops later parts but releases the next turn", async () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task, ["first", "second", "third"]);
  queue.delivered(take(), CONFIRMED, DELIVERY_TIME);
  take(base + 2000);
  incoming(2, 3000);
  restart();
  const processor = vi.fn<Processor>(async () => ({ kind: "none" }));
  const sendMessage = vi.fn();
  const sendAdminMessage = vi.fn(async () => adminReceipt);
  launch(processor, 1, { ...idle, sendMessage, sendAdminMessage });
  await vi.advanceTimersByTimeAsync(1100);
  expect(storage.getJob(task.id)?.status).toBe("uncertain");
  expect(storage.getOutbox(task.id)).toMatchObject([{ state: "sent", sent_at: DELIVERY_TIME, telegram_message_id: "91" }, { state: "uncertain" }, { state: "cancelled" }]);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(sendAdminMessage).toHaveBeenCalledOnce();
  expect(processor.mock.calls[0]?.[0].id).toBe(key(2));
  expect(notices()).toMatchObject([{ reason: "partial", state: "sent" }]);
});

test.each([true, false])("interrupted reaction retains confirmed text=%s and never repeats", (text) => {
  incoming(1);
  const task = prepareReactions(text ? ["first"] : []);
  if (text) {
    storage.queue(options).delivered(take(), CONFIRMED, DELIVERY_TIME);
  }
  take();
  restart();
  const queue = storage.queue(options);
  expect(queue.recover(DELIVERY_TIME, []).status).toBe(text ? "sent" : "uncertain");
  expect(storage.getJob(task.id)?.error_code).toBe("reaction_uncertain");
  expect(queue.takePart(DELIVERY_TIME, [])).toEqual({});
  expect(notices()).toHaveLength(text ? 0 : 1);
});

test("a saved result wins over an expired lease even without a processor", async () => {
  incoming(1);
  const task = reserve();
  prepare(task, ["saved"]);
  using database = new Database(path);
  database.exec("UPDATE jobs SET status='running',lease_until=1");
  restart();
  const sendMessage = vi.fn(async () => ({ message_id: 33, chat: { id: 100 }, text: "saved" }));
  worker = startQueue({ ...options, storage, transport: { ...idle, sendMessage }, processors: {}, maxHeavyOperations: 1, signal, now: Date.now, onError: vi.fn() });
  await vi.advanceTimersByTimeAsync(1100);
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(storage.getJob(task.id)).toMatchObject({ status: "sent", attempt: 1 });
});

test("failure and notification roll back together", () => {
  incoming(1);
  const task = reserve();
  using database = new Database(path);
  database.exec("CREATE TRIGGER fail_notice BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'rollback'); END");
  expect(() => storage.queue(options).complete(task, undefined, DELIVERY_TIME)).toThrow("rollback");
  expect(storage.getJob(task.id)?.status).toBe("running");
  expect(notices()).toEqual([]);
});

test.each(["refused", "network", "wrong chat"] as const)("no recursion or replay after owner notification %s", async (reason) => {
  incoming(1);
  const task = reserve();
  storage.queue(options).complete(task, undefined, DELIVERY_TIME);
  restart();
  const sendAdminMessage = vi.fn(async () => {
    if (reason === "network") {
      throw new Error("secret");
    }
    if (reason === "refused") {
      throw new DeliveryRefusal();
    }
    return { message_id: 1, chat: { id: 999, type: "private" } };
  });
  for (let round = 0; round < 2; round++) {
    launch(vi.fn(), 1, { ...idle, sendAdminMessage });
    await vi.advanceTimersByTimeAsync(1200);
    await worker?.stop();
    restart();
  }
  expect(sendAdminMessage).toHaveBeenCalledOnce();
  expect(notices()).toMatchObject([{ state: reason === "refused" ? "dead" : "uncertain", attempts: 1 }]);
});

test("administrative rate survives restart, groups errors and does not throttle requests", async () => {
  business(200);
  const sendAdminMessage = vi.fn(async () => adminReceipt);
  const processor: Processor = async () => {
    throw new Error("secret");
  };
  launch(processor, 1, { ...idle, sendAdminMessage });
  await vi.advanceTimersByTimeAsync(1100);
  await worker?.stop();
  restart();
  business(201);
  business(202);
  commit([message(1, "secret")]);
  launch(processor, 1, { ...idle, sendAdminMessage });
  await vi.advanceTimersByTimeAsync(59899);
  expect(sendAdminMessage).toHaveBeenCalledTimes(2);
  expect(storage.queue({ ...options, ownerId: "101" }).notifications.take(base + 100000, [])).toEqual({});
  await vi.advanceTimersByTimeAsync(20);
  expect(sendAdminMessage).toHaveBeenCalledTimes(3);
  expect(sendAdminMessage).toHaveBeenLastCalledWith("100", expect.stringContaining("Заданий: 2"), { inline_keyboard: [] }, expect.anything());
  expect(JSON.stringify(sendAdminMessage.mock.calls)).not.toContain("secret");
  expect(new Set(notices().map((row) => row.batch)).size).toBe(3);
});

test.each([true, false])("invalid inline output edits only intact correlation, cleared=%s", async (clear) => {
  chooseInlineResult();
  const task = reserve();
  storage.queue(options).complete(task, undefined, DELIVERY_TIME, false, JOB_ERROR.OUTPUT);
  if (clear) {
    storage.clearHistory(task.conversation.id);
  }
  restart();
  const editInlineMessage = vi.fn(async () => true);
  const sendMessage = vi.fn();
  launch(vi.fn(), 1, { ...idle, editInlineMessage, sendMessage });
  await vi.advanceTimersByTimeAsync(1100);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(editInlineMessage).toHaveBeenCalledTimes(clear ? 0 : 1);
  if (!clear) {
    expect(editInlineMessage).toHaveBeenCalledWith("target", "Не удалось подготовить ответ.", expect.anything());
  }
});

test("not modified is confirmation only for an inline edit", async () => {
  const api = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, async () => Response.json({ ok: false, error_code: 400, description: "Bad Request: message is not modified: same text" }));
  expect(await api.editInlineMessage("target", "expected", signal)).toBe(true);
  await expect(api.sendMessage({ mode: "ordinary", chatId: "100" }, "expected", signal)).rejects.toBeInstanceOf(DeliveryRefusal);
});

test.each(["manual", "revoked", "allowed", "unavailable"])("startup drains updates and checks saved Business access: %s", async (mode) => {
  const identity = business();
  const task = reserve();
  prepare(task, ["saved"]);
  vi.setSystemTime(base + 301000);
  const controller = new AbortController();
  const sendMessage = vi.fn(async () => ({ message_id: 33, chat: { id: 200 }, business_connection_id: "biz", text: "saved" }));
  const getBusinessConnection = vi.fn(async () => (mode === "unavailable" ? undefined : rights("biz", mode === "allowed").business_connection));
  const batches = [[message(3)], mode === "manual" ? [businessMessage(200, "biz", owner)] : []];
  const getUpdates: TelegramTransport["getUpdates"] = async (request, abort) => {
    if (request.timeout === 0) {
      expect(sendMessage).not.toHaveBeenCalled();
      return batches.shift() ?? [];
    }
    return new Promise((resolve) => abort.addEventListener("abort", () => resolve([]), { once: true }));
  };
  const environment = { ...validEnvironment, TELEGRAM_OWNER_USER_ID: "100", SQLITE_PATH: path };
  const running = runApplication({ environment, signal: controller.signal, log: vi.fn(), error: vi.fn(), transportFactory: () => ({ getMe, getUpdates, getBusinessConnection, sendMessage }) });
  await vi.advanceTimersByTimeAsync(50);
  controller.abort();
  expect(await running).toBe(mode === "unavailable" ? 1 : 0);
  expect(getBusinessConnection).toHaveBeenCalledTimes(mode === "manual" ? 0 : 1);
  expect(sendMessage).toHaveBeenCalledTimes(mode === "allowed" ? 1 : 0);
  expect(storage.getJob(task.id)?.status).toBe({ allowed: "sent", manual: "cancelled", revoked: "cancelled", unavailable: "ready" }[mode]);
  expect(storage.getConversation(identity)).toBeDefined();
});

test("restart preserves the 429 deadline, destination and sole retry", () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  const part = take();
  queue.delivered(part, { state: "refused", retryMs: 3000 }, DELIVERY_TIME);
  restart();
  const resumed = storage.queue(options);
  expect(resumed.takePart(DELIVERY_TIME + 2999, [])).toEqual({ at: DELIVERY_TIME + 3000 });
  const retry = take(DELIVERY_TIME + 3000);
  expect(retry).toEqual({ ...part, attempts: 1 });
  resumed.delivered(retry, { state: "refused", retryMs: 3000 }, DELIVERY_TIME + 3000);
  expect(storage.getJob(task.id)?.status).toBe("dead");
});

test("an invalid output never retries or leaks rejected content", async () => {
  incoming(1);
  const processor = vi.fn<Processor>(async () => ({ kind: "reply", texts: [" "] }));
  const sendAdminMessage = vi.fn(async () => adminReceipt);
  launch(processor, 1, { ...idle, sendAdminMessage });
  await vi.advanceTimersByTimeAsync(30000);
  expect(processor).toHaveBeenCalledOnce();
  expect(storage.getJob(key(1))?.error_code).toBe("invalid_result");
  expect(sendAdminMessage).toHaveBeenCalledOnce();
});

test("a normal stop requeues only active safe work and releases listeners", async () => {
  incoming(1);
  const processor: Processor = async (_, abort) => {
    await new Promise((resolve) => abort.addEventListener("abort", resolve, { once: true }));
    return { kind: "reply", texts: ["late"] };
  };
  launch(processor);
  await vi.advanceTimersByTimeAsync(1700);
  await worker?.stop();
  expect(storage.getJob(key(1))).toMatchObject({ status: "queued", attempt: 1, lease_until: null });
  expect(notices()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test("an expired lease without an attached processor parks once without a timer loop", async () => {
  incoming(1);
  const task = reserve();
  restart();
  const start = () => startQueue({ ...options, storage, transport: idle, processors: {}, maxHeavyOperations: 1, signal, now: Date.now, onError: vi.fn() });
  worker = start();
  expect(start).toThrow("Queue already active");
  await vi.advanceTimersByTimeAsync(305000);
  expect(storage.getJob(task.id)).toMatchObject({ status: "queued", attempt: 1, lease_until: null });
  expect(vi.getTimerCount()).toBe(0);
  expect(notices()).toEqual([]);
});

test.each(["generation", "exhausted", "member", "claim", "missing input"])("expired group checks %s before retry", (reason) => {
  commit([message(1), message(2)]);
  const task = reserve();
  using database = new Database(path);
  if (reason === "generation") {
    database.exec("UPDATE conversations SET generation=generation+1");
  }
  if (reason === "exhausted") {
    database.exec("UPDATE jobs SET attempt=3");
  }
  if (reason === "member") {
    database.exec("UPDATE jobs SET attempt=2 WHERE leader_id IS NOT NULL");
  }
  if (reason === "missing input") {
    database.exec("DELETE FROM messages WHERE source_message_id='2'");
  }
  if (reason === "claim") {
    expect(storage.reactionDecision(ordinary, "2", 0, 1)).toBe(true);
    expect(storage.claimOrdinaryReaction(ordinary, "2", 0)).toBe(true);
  }
  restart();
  const queue = storage.queue(options);
  const at = DELIVERY_TIME + 300000;
  expect(queue.recover(at, []).status).toBe(reason === "generation" ? "cancelled" : "dead");
  expect(queue.reserve(at + 10000, [])).toEqual({});
  expect(queue.recover(at + 10000, [])).toEqual({});
  expect(notices()).toHaveLength(reason === "generation" ? 0 : 1);
  expect(storage.getJob(task.id)?.status).toEqual(storage.getJob(key(2))?.status);
});

test("live timed-out work cannot persist a late result when the timer callback is delayed", async () => {
  incoming(1);
  const processor = vi.fn<Processor>(async () => {
    vi.setSystemTime(Date.now() + 300001);
    return { kind: "reply", texts: ["expired"] };
  });
  launch(processor);
  await vi.advanceTimersByTimeAsync(1010);
  expect(storage.getJob(key(1))).toMatchObject({ error_code: "timeout", status: "queued" });
  expect(storage.getOutbox(key(1))).toEqual([]);
});

test("an existing claim prevents repeat processing after a transient failure", () => {
  incoming(1);
  const task = reserve();
  expect(storage.reactionDecision(ordinary, "1", 0, 1)).toBe(true);
  expect(storage.claimOrdinaryReaction(ordinary, "1", 0)).toBe(true);
  const queue = storage.queue(options);
  queue.complete(task, undefined, DELIVERY_TIME, false, JOB_ERROR.TEMPORARY);
  expect(storage.getJob(task.id)).toMatchObject({ status: "dead", error_code: "recovery_failed" });
  expect(queue.reserve(DELIVERY_TIME + 3000, [])).toEqual({});
});

test.each(["pending", "sent", "sending"] as const)("queued job with preexisting %s output cannot regenerate", (state) => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task, ["saved"]);
  using database = new Database(path);
  database.exec("UPDATE jobs SET status='queued'");
  database.prepare("UPDATE outbox SET state=?,sent_at=?").run(state, state === "sent" ? DELIVERY_TIME : null);
  expect(queue.reserve(DELIVERY_TIME, [])).toEqual({ skip: true });
  const expected = { pending: "ready", sent: "sent", sending: "uncertain" };
  expect(storage.getJob(task.id)?.status).toBe(expected[state]);
  expect(queue.takePart(DELIVERY_TIME, []).part?.content).toBe(state === "pending" ? "saved" : undefined);
});

test("an unconfirmed owner warning survives clear during send without restoring content", async () => {
  incoming(1);
  const task = reserve();
  const queue = storage.queue(options);
  queue.complete(task, undefined, DELIVERY_TIME);
  const warning = queue.notifications.take(DELIVERY_TIME, []).notice;
  if (!warning) {
    throw new Error("missing warning");
  }
  storage.clearHistory(chat());
  restart();
  expect(storage.queue(options).notifications.recover(DELIVERY_TIME)).toBe(1);
  expect(storage.queue(options).notifications.take(DELIVERY_TIME, [])).toEqual({});
  expect(notices()).toMatchObject([{ state: "uncertain", attempts: 1 }]);
  expect(storage.history(chat())).toEqual([]);
});

test("a private warning is never directed to an invalid numeric owner", () => {
  incoming(1);
  const task = reserve();
  storage.queue(options).complete(task, undefined, DELIVERY_TIME);
  using database = new Database(path);
  database.exec("UPDATE notifications SET owner_id='-1'");
  const queue = storage.queue({ ...options, ownerId: "-1" });
  expect(queue.notifications.take(DELIVERY_TIME, [])).toEqual({ skip: true });
  expect(notices()).toMatchObject([{ state: "cancelled", attempts: 0 }]);
});

test("a permanently refused service edit has no sendMessage fallback", async () => {
  chooseInlineResult();
  const editInlineMessage = vi.fn(async () => {
    throw new DeliveryRefusal();
  });
  const sendMessage = vi.fn();
  const sendAdminMessage = vi.fn();
  launch(
    async () => {
      throw new ProcessorFailure(JOB_ERROR.INVALID);
    },
    1,
    { ...idle, editInlineMessage, sendMessage, sendAdminMessage },
  );
  await vi.advanceTimersByTimeAsync(10000);
  expect(editInlineMessage).toHaveBeenCalledOnce();
  expect(sendMessage).not.toHaveBeenCalled();
  expect(sendAdminMessage).not.toHaveBeenCalled();
  expect(notices()).toMatchObject([{ state: "dead", attempts: 1 }]);
});

test("a failed timeout write stops the worker and waits for the handler", async () => {
  incoming(1);
  const gate = Promise.withResolvers<void>();
  const onError = vi.fn();
  using database = new Database(path);
  database.exec("CREATE TRIGGER timeout_failure BEFORE UPDATE OF error_code ON jobs WHEN NEW.error_code='timeout' BEGIN SELECT RAISE(ABORT,'private'); END");
  const processor: Processor = async () => {
    await gate.promise;
    return { kind: "none" };
  };
  worker = startQueue({ ...options, storage, transport: idle, processors: { ordinary_text: processor }, processorTimeoutMs: 100, maxHeavyOperations: 1, signal, now: Date.now, onError });
  await vi.advanceTimersByTimeAsync(1200);
  gate.resolve();
  await worker.stop();
  expect(onError).toHaveBeenCalledOnce();
  expect(storage.getJob(key(1))?.status).toBe("running");
  expect(vi.getTimerCount()).toBe(0);
});

test("recovery cancels an invalid notification destination", async () => {
  incoming(1);
  const task = reserve();
  storage.queue(options).complete(task, undefined, DELIVERY_TIME);
  using database = new Database(path);
  database.exec("UPDATE notifications SET owner_id='-1'");
  const log = vi.fn();
  worker = startQueue({ ...options, ownerId: "-1", storage, transport: idle, processors: {}, maxHeavyOperations: 1, signal, now: Date.now, log, onError: vi.fn() });
  await vi.advanceTimersByTimeAsync(1100);
  expect(log).toHaveBeenCalledWith("notification cancelled");
  expect(vi.getTimerCount()).toBe(0);
});

test("more than 64 expired leases yield to the scheduler without spinning", async () => {
  for (let index = 0; index < 65; index++) {
    business(200 + index);
    reserve();
  }
  const log = vi.fn();
  worker = startQueue({ ...options, storage, transport: idle, processors: {}, maxHeavyOperations: 1, signal, now: Date.now, log, onError: vi.fn() });
  await vi.advanceTimersByTimeAsync(305000);
  using database = new Database(path);
  expect(database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status='queued' AND attempt=1").get()?.count).toBe(65);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("recovery batch"));
  expect(vi.getTimerCount()).toBe(0);
});

test("a second bot cannot commit a receipt for live work", () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task, ["one"]);
  const part = take();
  storage.queue({ ...options, botId: "43" }).delivered(part, CONFIRMED, DELIVERY_TIME);
  expect(storage.getJob(task.id)?.status).toBe("sending");
  queue.delivered(part, CONFIRMED, DELIVERY_TIME);
  expect(storage.getJob(task.id)?.status).toBe("sent");
});

test("a missing sender leaves an interrupted reservation uncertain", () => {
  incoming(1);
  const task = reserve();
  prepare(task, ["one"]);
  take();
  using database = new Database(path);
  database.exec("DELETE FROM outbox");
  restart();
  expect(storage.queue(options).recover(DELIVERY_TIME, []).status).toBe("uncertain");
  expect(notices()).toMatchObject([{ reason: "unknown" }]);
});

test("retry rejects a group containing a member from a different generation", () => {
  commit([message(1), message(2)]);
  const task = reserve();
  const queue = storage.queue(options);
  queue.complete(task, undefined, DELIVERY_TIME, false, JOB_ERROR.TEMPORARY);
  using database = new Database(path);
  database.exec("UPDATE jobs SET generation=generation+1 WHERE leader_id IS NOT NULL");
  expect(queue.reserve(DELIVERY_TIME + 2000, [])).toEqual({ skip: true });
  expect(storage.getJob(task.id)).toMatchObject({ status: "dead", error_code: "recovery_failed", attempt: 1 });
  expect(storage.getOutbox(task.id)).toEqual([]);
});

test("an old receipt cannot replace an active retry or change the committed reply", () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task, ["one"]);
  const first = take();
  queue.delivered(first, { state: "refused", retryMs: 1000 }, DELIVERY_TIME);
  const retry = take(DELIVERY_TIME + 1000);
  queue.delivered(first, CONFIRMED, DELIVERY_TIME + 1001);
  expect(storage.getJob(task.id)?.status).toBe("sending");
  queue.delivered(retry, CONFIRMED, DELIVERY_TIME + 1002);
  queue.delivered(retry, { state: "uncertain" }, DELIVERY_TIME + 1003);
  expect(storage.getOutbox(task.id)).toMatchObject([{ state: "sent", attempts: 2, sent_at: DELIVERY_TIME + 1002 }]);
  expect(storage.history(chat())).toHaveLength(2);
  expect(notices()).toEqual([]);
});

test("direct failure waits for its own chat and keeps priority over a pending admin event", () => {
  business();
  const queue = storage.queue(options);
  queue.complete(reserve(), undefined, DELIVERY_TIME);
  incoming(1, 2000);
  queue.complete(reserve(3000), undefined, base + 3000);
  expect(queue.notifications.take(base + 3000, [chat()])).toEqual({});
  expect(queue.notifications.take(base + 3000, []).notice?.reason).toBe("request");
  expect(queue.notifications.take(base + 3000, []).notice?.reason).toBe("business");
});

test("reconciles an uncertain part of a ready reply without dispatching its tail", () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  using database = new Database(path);
  database.exec("UPDATE outbox SET state='uncertain' WHERE part=1");
  expect(queue.takePart(DELIVERY_TIME, [])).toEqual({ skip: true });
  expect(storage.getOutbox(task.id).map((part) => part.state)).toEqual(["uncertain", "cancelled"]);
  expect(storage.getJob(task.id)?.status).toBe("uncertain");
});

const ai = createTextProcessors({ apiUrl: "http://iigorbot-ai:8080/v1", modelId: "Qwen3.5-4B", contextTokens: 4096, timeoutMs: 120000 });

function completionResponse(decision: unknown = { kind: "reply", intent: "continue", texts: ["готово"], reactions: [] }) {
  return Response.json({ model: "Qwen3.5-4B", choices: [{ message: { role: "assistant", content: JSON.stringify(decision) }, finish_reason: "stop" }] });
}

test("one generation per merged group, only Queue retries after 2 and 8 seconds", async () => {
  using request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(completionResponse());
  incoming(1);
  incoming(2, 100);
  const sendMessage = vi.fn(async (_: unknown, text: string) => ({ message_id: 100, chat: { id: 100 }, text }));
  launch(ai.ordinary_text, 1, { ...idle, sendMessage });
  await vi.advanceTimersByTimeAsync(1100);
  expect(request).toHaveBeenCalledOnce();
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).messages[1].content).toBe('"1"\n"2"');
  await vi.advanceTimersByTimeAsync(2000);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(8000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(storage.getJob(key(1))).toMatchObject({ attempt: 3, status: "sent" });
  expect(storage.getOutbox(key(1))).toMatchObject([{ content: "готово", state: "sent" }]);
});

test("clearing a chat aborts AI and fences a late HTTP reply", async () => {
  const pending = Promise.withResolvers<Response>();
  using request = vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
  incoming(1);
  const id = key(1);
  launch(ai.ordinary_text);
  await vi.advanceTimersByTimeAsync(1100);
  storage.clearHistory(chat());
  worker?.wake();
  await vi.advanceTimersByTimeAsync(10);
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  pending.resolve(completionResponse());
  await vi.advanceTimersByTimeAsync(12000);
  expect(request).toHaveBeenCalledOnce();
  expect(storage.getOutbox(id)).toEqual([]);
});

test("recovery sends a stored AI reply without regenerating", async () => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse());
  incoming(1);
  const task = reserve();
  const output = await ai.ordinary_text(task, signal);
  storage.queue(options).complete(task, validateResult(task, output), base + 1000);
  restart();
  const sendMessage = vi.fn(async (_: unknown, text: string) => ({ message_id: 100, chat: { id: 100 }, text }));
  launch(ai.ordinary_text, 1, { ...idle, sendMessage });
  await vi.advanceTimersByTimeAsync(1500);
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  expect(storage.getJob(task.id)?.status).toBe("sent");
});

test("application routes merged updates through the default AI processor and mocked transport", async () => {
  using request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ prompt: "test" }))
    .mockResolvedValueOnce(Response.json({ tokens: [1] }))
    .mockResolvedValueOnce(completionResponse());
  const controller = new AbortController();
  const pending = Promise.withResolvers<unknown[]>();
  const getUpdates = vi
    .fn()
    .mockResolvedValueOnce([message(1), message(2)])
    .mockResolvedValueOnce([])
    .mockReturnValue(pending.promise);
  const sendMessage = vi.fn(async (_: unknown, text: string) => ({ message_id: 100, chat: { id: 100 }, text }));
  const environment = { ...validEnvironment, AI_API_URL: "http://iigorbot-ai:8080/v1", AI_MODEL_ID: "Qwen3.5-4B", TELEGRAM_OWNER_USER_ID: "100", SQLITE_PATH: path };
  const running = runApplication({ environment, signal: controller.signal, transportFactory: () => ({ getMe, getUpdates, sendMessage }), log: () => {} });
  await vi.advanceTimersByTimeAsync(1200);
  controller.abort();
  pending.resolve([]);
  expect(await running).toBe(0);
  expect(request).toHaveBeenCalledTimes(3);
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(storage.getOutbox(key(1))).toMatchObject([{ state: "sent", content: "готово" }]);
});

test("a misrouted voice task never reaches the text model", async () => {
  using request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected HTTP"));
  incoming(1);
  const task: Task = { ...reserve(), type: JOB_TYPE.TRANSCRIBE, audio: { kind: "voice", messageId: "1", file_id: "synthetic" } };
  await expect(ai.ordinary_text(task, signal)).rejects.toMatchObject({ code: JOB_ERROR.INVALID });
  expect(request).not.toHaveBeenCalled();
});

test("one merged AI decision delivers both parts in order before reacting to the second message", async () => {
  const decision = { kind: "reply", intent: "wind_down", texts: ["круто", "поздравляю"], reactions: [{ index: 2, emoji: "🎉" }] };
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse(decision));
  const delivered: string[] = [];
  const sendMessage = async (_: unknown, text: string) => ({ message_id: 100 + delivered.push(text), chat: { id: 100 }, text });
  const setMessageReaction = vi.fn(async () => true);
  incoming(1);
  vi.setSystemTime(base + 100);
  commit([message(2, "ура, победа!")]);
  launch(ai.ordinary_text, 1, { ...idle, sendMessage, setMessageReaction });
  await vi.advanceTimersByTimeAsync(10000);
  expect(request).toHaveBeenCalledOnce();
  expect(delivered).toEqual(["круто", "поздравляю"]);
  expect(setMessageReaction).toHaveBeenCalledWith({ mode: "ordinary", chatId: "100", messageId: "2" }, "🎉", expect.anything());
  expect(storage.getConversation(ordinary)?.state).toBe("winding_down");
  expect(storage.getOutbox(key(1)).map((part) => part.content)).toEqual(["круто", "поздравляю", "🎉"]);
});

test("invalid structured output is terminal and never becomes a silent success", async () => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "reply", texts: ["bad"], intent: "continue", reactions: [], destination: "other" }));
  incoming(1);
  launch(ai.ordinary_text);
  await vi.advanceTimersByTimeAsync(12000);
  expect(request).toHaveBeenCalledOnce();
  expect(storage.getOutbox(key(1))).toEqual([]);
  expect(storage.getJob(key(1))).toMatchObject({ status: "dead", error_code: JOB_ERROR.OUTPUT });
});

test("AI Business decision keeps the prefix in transport and the prior state on retry", async () => {
  using request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(completionResponse({ kind: "reply", intent: "continue", texts: ["привет"] }));
  const identity = business();
  const calls: unknown[] = [];
  const transport = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, async (url, init) => {
    const body = JSON.parse((init as { body: string }).body);
    if (String(url).endsWith("/sendMessage")) {
      calls.push(body);
      return Response.json({ ok: true, result: { message_id: 9, chat: { id: 200 }, business_connection_id: "biz", text: body.text } });
    }
    return Response.json({ ok: true, result: true });
  });
  launch(ai.business_text, 1, { ...idle, sendMessage: transport.sendMessage });
  await vi.advanceTimersByTimeAsync(5000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]?.[1]?.body).toBe(request.mock.calls[1]?.[1]?.body);
  expect(calls).toEqual([{ chat_id: "200", business_connection_id: "biz", text: "AI-ассистент: привет" }]);
  expect(storage.getConversation(identity)?.state).toBe("active");
});

test("one structured inline response maps to a single edit", async () => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "reply", texts: ["привет", "опоздаю"] }));
  const [query] = commit([{ update_id: ++sequence, inline_query: { id: "q", from: owner, query: "inline" } }]);
  if (query?.effect?.kind !== "inline_query") {
    throw new Error("invalid query");
  }
  commit([{ update_id: ++sequence, chosen_inline_result: { from: owner, result_id: query.effect.resultId, inline_message_id: "target", query: "inline" } }]);
  const editInlineMessage = vi.fn(async () => true);
  launch(ai.inline_text, 1, { ...idle, editInlineMessage });
  await vi.advanceTimersByTimeAsync(1000);
  expect(request).toHaveBeenCalledOnce();
  expect(editInlineMessage.mock.calls).toEqual([["target", "привет\n\nопоздаю", expect.anything()]]);
});

test.each([{ reactionsEnabled: false }, { reactionProbability: 0 }])("disabled Ordinary proposals use a text-only grammar %#", async (fields) => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "reply", intent: "continue", texts: ["ok"] }));
  commit([message(1, "ура!")]);
  const queue = storage.queue({ ...options, policy: { ...policy, ...fields } });
  const task = queue.reserve(DELIVERY_TIME, []).task;
  if (!task) {
    throw new Error("missing task");
  }
  expect(task.reactionsEnabled).toBe(false);
  const result = await ai.ordinary_text(task, signal);
  const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
  expect(body.response_format.json_schema.schema.properties).not.toHaveProperty("reactions");
  expect(validateResult(task, result).actions).toHaveLength(1);
});

test("a structured handoff pauses Business without a synthetic answer", async () => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "handoff" }));
  const identity = business();
  const task = reserve();
  const result = await ai.business_text(task, signal);
  storage.queue(options).complete(task, validateResult(task, result), DELIVERY_TIME);
  expect(request).toHaveBeenCalledOnce();
  expect(storage.getConversation(identity)?.manual_until).toBe(DELIVERY_TIME + 300000);
  expect(storage.getOutbox(task.id)).toEqual([]);
});

test.each(["до завтра, спокойной ночи", "Спасибо! До встречи.", "спокойной ночи!", "до свидания"])("ends an unambiguous farewell without inference: %s", async (farewell) => {
  const identity = business();
  const task = reserve();
  storage.queue(options).complete(task, validateResult(task, { kind: "none" }), DELIVERY_TIME);
  vi.setSystemTime(DELIVERY_TIME);
  const processor = vi.fn<Processor>(async () => ({ kind: "handoff" }));
  launch(processor);
  commit([peerText(farewell)]);
  await vi.advanceTimersByTimeAsync(1100);
  expect(processor).not.toHaveBeenCalled();
  expect(storage.getConversation(identity)).toMatchObject({ state: "closed", manual_until: null });
  commit([peerText("спасибо! а как дела?")]);
  await vi.advanceTimersByTimeAsync(1100);
  expect(processor).toHaveBeenCalledOnce();
});
test("malformed model decision resolves an Inline placeholder exactly once", async () => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "handoff", destination: "other" }));
  chooseInlineResult();
  const editInlineMessage = vi.fn(async () => true);
  const sendMessage = vi.fn();
  launch(ai.inline_text, 1, { ...idle, editInlineMessage, sendMessage });
  await vi.advanceTimersByTimeAsync(12000);
  expect(request).toHaveBeenCalledOnce();
  expect(sendMessage).not.toHaveBeenCalled();
  expect(editInlineMessage.mock.calls).toEqual([["target", "Не удалось подготовить ответ.", expect.anything()]]);
});

test("Business keeps a playful deflection in its own dialog without reactions", async () => {
  const joke = "могу только отправить голубя, и тот в отпуске";
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "reply", intent: "continue", texts: [joke] }));
  const identity = business();
  commit([peerText("Встретимся вечером?")]);
  const sendMessage = vi.fn(async (_: unknown, text: string) => ({ message_id: 9, chat: { id: 200 }, business_connection_id: "biz", text }));
  const setMessageReaction = vi.fn();
  launch(ai.business_text, 1, { ...idle, sendMessage, setMessageReaction });
  await vi.advanceTimersByTimeAsync(4000);
  expect(request).toHaveBeenCalledOnce();
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ mode: "business", chatId: "200", connectionId: "biz" }, joke, expect.anything());
  expect(setMessageReaction).not.toHaveBeenCalled();
  expect(storage.getConversation(identity)).toMatchObject({ state: "active", manual_until: null });
});

test("a request to stop can pause Business without sending a last reply", async () => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "handoff" }));
  const identity = business();
  commit([peerText("Больше не связывайтесь со мной")]);
  const sendMessage = vi.fn();
  launch(ai.business_text, 1, { ...idle, sendMessage });
  await vi.advanceTimersByTimeAsync(2000);
  expect(storage.getConversation(identity)?.manual_until).toBeGreaterThan(Date.now());
  commit([peerText("Эй")]);
  await vi.advanceTimersByTimeAsync(3000);
  expect(request).toHaveBeenCalledOnce();
  expect(sendMessage).not.toHaveBeenCalled();
});

test.each([0, 1, 9, 10, 11, 100])("restores the last complete turns after %i jobs", (count) => {
  for (let id = 1; id <= count; id++) {
    const start = id * 3000;
    incoming(id, start);
    const task = reserve(start + 1000);
    storage.ai.remember(task, id % 3 === 0 ? "local" : id % 3 === 1 ? "cloud" : "fallback", []);
    const queue = prepare(task, ["a", "b"], start + 1000);
    for (let i = 0; i < 2; i++) {
      const at = base + start + 1000 + i * 500;
      queue.delivered(take(at, queue), { state: "confirmed", messageId: String(1000 + id * 2 + i), text: `${String(id)}-${i}` }, at);
    }
  }
  restart();
  incoming(500, (count + 1) * 3000);
  const task = reserve((count + 1) * 3000 + 1000);
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  for (const cloud of [false, true]) {
    const expected = ids
      .filter((i) => !cloud || i % 3 === 1)
      .slice(-10)
      .map((i) => ({ inputs: [String(i)], answers: [`${i}-0`, `${i}-1`] }));
    expect(storage.ai.history(task, cloud)).toEqual(expected);
  }
  expect(storage.ai.history({ ...task, conversation: { ...task.conversation, connection_id: "other" } }, false)).toEqual([]);
  storage.clearHistory(chat());
  restart();
  expect(storage.ai.history(task, false)).toEqual([]);
});

test("only one turn for a group and no partial text on restart", () => {
  incoming(1);
  incoming(2, 100);
  const task = reserve(1100);
  storage.ai.remember(task, "cloud", []);
  const queue = prepare(task, ["a", "b"], 1100);
  queue.delivered(take(base + 1100, queue), CONFIRMED, base + 1100);
  restart();
  const next = { ...task, id: "next" };
  expect(storage.ai.history(next, true)).toEqual([]);
  storage.queue(options).delivered(take(base + 3000), { ...CONFIRMED, messageId: "92", text: "b" }, base + 3000);
  expect(storage.ai.history(next, true)).toEqual([{ inputs: ["1", "2"], answers: ["delivered", "b"] }]);
});

test("owner edit fences confirmed memory without replaying a command", () => {
  incoming(1);
  const task = reserve();
  storage.ai.remember(task, "cloud", ["secret"]);
  const q = prepare(task, ["answer"]);
  q.delivered(take(), CONFIRMED, DELIVERY_TIME);
  const next = { ...task, id: "next" };
  expect(storage.ai.history(next, true)).toHaveLength(1);
  const edited = message(1, "/clear");
  commit([{ update_id: edited.update_id, edited_message: edited.message }]);
  expect(storage.ai.history(next, true)).toEqual([]);
  using db = new Database(path);
  expect(db.prepare("SELECT speech FROM jobs").get()?.speech).toBe('["secret"]');
  storage.clearHistory(chat());
  expect(db.prepare("SELECT speech FROM jobs").get()?.speech).toBeNull();
});

test("migrates version seven with populated storage twice", () => {
  storage.close();
  const file = join(directory, "seven.sqlite");
  using db = new Database(file);
  migrate(db, migrations.slice(0, 7));
  db.exec("INSERT INTO conversations(id,bot_id,mode,scope_id,updated_at) VALUES('c','42','ordinary','100',0)");
  migrate(db);
  migrate(db);
  expect(db.prepare("SELECT id FROM conversations").get()?.id).toBe("c");
  expect(db.prepare("pragma integrity_check").get()?.integrity_check).toBe("ok");
  expect(db.prepare("pragma foreign_key_check").all()).toEqual([]);
  storage = Storage.open(path);
});

test("a queued local message stays local after switching to cloud", () => {
  storage.ai.save("42", { ...storage.ai.read("42"), ordinary: "LOCAL" });
  incoming(1);
  storage.ai.save("42", { ...storage.ai.read("42"), ordinary: "CLOUD" });
  restart();
  expect(storage.ai.localOnly(reserve())).toBe(true);
});
test.each(["cloud", "local", "fallback"] as const)("explicit reply retrieves only authorized %s media", (route) => {
  const photo = { ...message(1).message, text: undefined, caption: "test", photo: [{ file_id: "photo1", width: 100, height: 100 }] };
  commit([{ update_id: sequence, message: photo }]);
  const task = reserve();
  storage.ai.remember(task, route, []);
  const q = prepare(task, ["ok"]);
  q.delivered(take(), CONFIRMED, DELIVERY_TIME);
  vi.setSystemTime(base + 3000);
  const second = message(2, "what color?");
  commit([{ ...second, message: { ...second.message, reply_to_message: photo } }]);
  const next = reserve(4000);
  expect(storage.ai.referencedMedia(next, false, 10)?.file_id).toBe("photo1");
  expect(!!storage.ai.referencedMedia(next, true, 10)).toBe(route === "cloud");
  expect(JSON.stringify(storage.ai.history(next, false))).not.toContain("photo1");
});

test("stale attempt cannot reclassify recovered local content as cloud", () => {
  incoming(1);
  const first = reserve();
  storage.ai.remember(first, "cloud", []);
  restart();
  const q = storage.queue(options);
  const expires = DELIVERY_TIME + 300000;
  expect(q.recover(expires, []).status).toBe("queued");
  const second = reserve(expires + 2000 - base);
  storage.ai.remember(second, "local", []);
  storage.ai.remember(first, "cloud", ["late"]);
  prepare(second, ["second"], expires + 2000 - base);
  q.delivered(take(expires + 2000), CONFIRMED, expires + 2000);
  restart();
  const next = { ...second, id: "next" };
  expect(storage.ai.history(next, true)).toEqual([]);
  expect(storage.ai.history(next, false)).toEqual([{ inputs: ["1"], answers: ["delivered"] }]);
});

test.each(["pending", "partial", "uncertain", "cleared"] as const)("memory fencing through restart with %s delivery", (phase) => {
  incoming(1);
  const task = reserve();
  storage.ai.remember(task, "cloud", []);
  const q = prepare(task);
  if (phase !== "pending") {
    q.delivered(take(), CONFIRMED, DELIVERY_TIME);
  }
  if (phase === "uncertain") {
    take(base + 4000);
  }
  if (phase === "cleared") {
    storage.clearHistory(chat());
  }
  restart();
  const restored = storage.queue(options);
  restored.recover(base + 5000, []);
  const next = { ...task, id: "next" };
  expect(storage.ai.history(next, false)).toEqual([]);
  expect(storage.ai.history(next, true)).toEqual([]);
});
test("inline never reads ordinary turns or attachments", () => {
  incoming(1);
  const task = reserve();
  storage.ai.remember(task, "cloud", []);
  const q = prepare(task, ["ok"]);
  q.delivered(take(), CONFIRMED, DELIVERY_TIME);
  const other = { ...task, id: "next", conversation: { ...task.conversation, mode: "inline" as const } };
  expect(storage.ai.history(other, false)).toEqual([]);
  expect(storage.ai.referencedMedia(other, false, 10)).toBeUndefined();
});

test("cloud reservation survives restart and prevents another charge", () => {
  incoming(1);
  const task = reserve();
  expect(storage.ai.reserve(task, base, "text", "test", 1)).toBeDefined();
  restart();
  expect(storage.ai.reserve({ ...task, attempt: 2 }, base + 600000, "text", "test", 1)).toBeUndefined();
});
test.each([2, 5, 10])("orders %i album members after replay and restart", (n) => {
  const items = Array.from({ length: n }, (_, i) => {
    const entry = message(n - i);
    return { ...entry, message: { ...entry.message, text: undefined, caption: String(n - i), media_group_id: "one", photo: [{ file_id: String(n - i), width: 100, height: 100 }] } };
  });
  commit(items);
  restart();
  const job = reserve();
  if (job.type === "transcribe") {
    throw new Error();
  }
  expect(job.messages.map((m) => m.text)).toEqual(Array.from({ length: n }, (_, i) => String(i + 1)));
});
test("long transcript survives restart after the first confirmed part", () => {
  const audio = message(2);
  commit([message(1, "/transcribe"), { ...audio, update_id: ++sequence, message: { ...audio.message, text: undefined, voice: { file_id: "sample" } } }]);
  const job = reserve();
  expect(job.type).toBe("transcribe");
  const text = `${"Я".repeat(4095)}👩‍💻${" Слово. ".repeat(1400)}Конец`;
  const q = prepare(job, [text]);
  const parts = storage.getOutbox(job.id);
  expect(parts.map((p) => p.content).join("")).toBe(text);
  expect(parts.every((p) => p.content.length <= 4096)).toBe(true);
  expect(parts[1]?.content.startsWith("👩‍💻")).toBe(true);
  q.delivered(take(), CONFIRMED, DELIVERY_TIME);
  restart();
  expect(storage.queue(options).takePart(base + 5000, []).part?.part).toBe(2);
});
test.each(["cloud", "local"] as const)("recent single photo for a follow-up in %s", (route) => {
  const photo = { ...message(1).message, text: undefined, caption: "test", photo: [{ file_id: "photo1", width: 100, height: 100 }] };
  commit([{ update_id: sequence, message: photo }]);
  const task = reserve();
  storage.ai.remember(task, route, []);
  prepare(task, ["ok"]).delivered(take(), CONFIRMED, DELIVERY_TIME);
  vi.setSystemTime(base + 3000);
  commit([message(2, "А справа что написано?")]);
  restart();
  const next = reserve(4000);
  expect(storage.ai.referencedMedia(next, false, 10)?.file_id).toBe("photo1");
  expect(!!storage.ai.referencedMedia(next, true, 10)).toBe(route === "cloud");
  vi.setSystemTime(base + 301000);
  expect(storage.ai.referencedMedia(next, false, 10)).toBeUndefined();
});
test.each(["ordinary", "business"] as const)("multimodal %s survives two deadlines and restart", async (mode) => {
  const isBusiness = mode === "business";
  const photo = [{ file_id: "sample", width: 320, height: 200 }];
  if (isBusiness) {
    const chat = storage.createConversation({ ...ordinary, mode, connection_id: "biz", scope_id: "200" });
    storage.saveSettings({ conversation_id: chat.id, allow_auto: true, owner_pause: false, tool_policy: policy.tools, style: {}, retention: {} });
    commit([rights("biz", true)]);
    const event = businessMessage();
    commit([{ ...event, business_message: { ...event.business_message, text: undefined, caption: "Какой цвет?", photo } }]);
  } else {
    const event = message(1);
    commit([{ ...event, message: { ...event.message, text: undefined, caption: "Какой цвет?", photo } }]);
  }
  const q = storage.queue({ ...options, processorTimeoutMs: 900000 });
  vi.setSystemTime(DELIVERY_TIME);
  const job = q.reserve(Date.now(), []).task;
  if (!job || job.type === "transcribe") {
    throw new Error();
  }
  const read = vi.fn(async () => ({ kind: "image" as const, frames: ["data:image/jpeg;base64,AA=="] }));
  using reader = vi.spyOn(media, "mediaReader").mockReturnValue(read);
  const config = loadConfig({ ...validEnvironment, AI_API_URL: "http://localhost:8080" });
  const run = providers(config, storage.ai, { OPENROUTER_KEY_FILE: ".nvmrc" })[job.type];
  const result = { kind: "reply", intent: "continue", texts: ["Красный"], ...(!isBusiness && { reactions: [] }) };
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/props") {
      return Response.json({ modalities: { vision: true } });
    }
    if (url.pathname === "/apply-template") {
      return Response.json({ prompt: "test" });
    }
    if (url.pathname === "/tokenize") {
      return Response.json({ tokens: [1] });
    }
    const body = JSON.parse(String(init.body));
    calls.push(body.model);
    if (body.model === model) {
      return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
    }
    await new Promise((resolve) => setTimeout(resolve, 299000));
    return Response.json({ model: config.ai.modelId, choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(result) } }] });
  });
  try {
    const output = run(job, signal, () => q.isCurrent(job, Date.now()));
    await vi.advanceTimersByTimeAsync(301000);
    expect(q.recover(Date.now(), []).at).toBe(DELIVERY_TIME + 900000);
    expect(q.reserve(Date.now(), []).task).toBeUndefined();
    await vi.advanceTimersByTimeAsync(298000);
    q.complete(job, validateResult(job, await output), Date.now());
    const part = take(Date.now(), q);
    q.delivered(part, { ...CONFIRMED, text: "Красный" }, Date.now());
    expect(reader).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(calls).toEqual([model, config.ai.modelId]);
    restart();
    expect(storage.getJob(job.id)?.status).toBe("sent");
    expect(storage.getOutbox(job.id)).toHaveLength(1);
    expect(storage.queue(options).takePart(Date.now() + 10000, []).part).toBeUndefined();
    expect(storage.ai.history({ ...job, id: "next" }, true)).toEqual([]);
    expect(storage.ai.history({ ...job, id: "next" }, false)).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("two albums inside one merge window remain separate after restart", () => {
  const events = ["a", "a", "b", "b"].map((album, index) => {
    const event = message(index + 1);
    return { ...event, message: { ...event.message, text: undefined, media_group_id: album, photo: [{ file_id: String(index), width: 100, height: 100 }] } };
  });
  commit(events);
  restart();
  const first = reserve();
  if (first.type === "transcribe") {
    throw new Error();
  }
  expect(first.messages.map((m) => m.media?.album)).toEqual(["a", "a"]);
  prepare(first, ["ok"]).delivered(take(), CONFIRMED, DELIVERY_TIME);
  const second = reserve(5000);
  if (second.type === "transcribe") {
    throw new Error();
  }
  expect(second.messages.map((m) => m.media?.album)).toEqual(["b", "b"]);
});
test("version 8 upgrade preserves settings, speech and usage", () => {
  using db = new Database(":memory:");
  migrate(db, migrations.slice(0, 8));
  db.exec(`INSERT INTO conversations(id,bot_id,mode,scope_id,updated_at) VALUES('c','42','ordinary','100',0);
 INSERT INTO jobs(id,conversation_id,generation,type,payload,status,not_before,idempotency_key,created_at,updated_at,speech) VALUES('one','c',1,'ordinary_text','{}','sent',0,'key',1,1,'["Hello"]');
 INSERT INTO ai_settings(bot,value) VALUES('42','{"ordinary":"LOCAL"}');
 INSERT INTO ai_usage(bot,started,mode,media,model,reserved,cost) VALUES('42',1,'ordinary','text','demo',100,10)`);
  migrate(db);
  migrate(db);
  expect(db.prepare("SELECT speech,cloud_started FROM jobs").get()).toMatchObject({ speech: '["Hello"]', cloud_started: 0 });
  expect(db.prepare("SELECT value FROM ai_settings").get()?.value).toContain("LOCAL");
  expect(db.prepare("SELECT cost FROM ai_usage").get()?.cost).toBe(10);
  expect(db.prepare("pragma integrity_check").get()?.integrity_check).toBe("ok");
  expect(db.prepare("pragma foreign_key_check").all()).toEqual([]);
});

test.each(["↪ Не пиши мне", "Переслано: оставь меня в покое", "Forwarded message: stop", "«Не звони»", "> quoted"])("ignores a handoff on quoted material %s", async (text) => {
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(completionResponse({ kind: "handoff" }));
  const identity = business();
  const task = reserve();
  if (task.type !== JOB_TYPE.BUSINESS) {
    throw Error("Business task required");
  }
  const result = await ai.business_text({ ...task, messages: task.messages.map((m) => ({ ...m, text })) }, signal);
  expect(request).toHaveBeenCalledOnce();
  expect(result.kind).toBe("none");
  storage.queue(options).complete(task, validateResult(task, result), DELIVERY_TIME);
  expect(storage.getSettings(chat(identity))?.allow_auto).toBe(true);
  expect(storage.queue(options).notifications.take(DELIVERY_TIME, []).notice).toBeUndefined();
});
