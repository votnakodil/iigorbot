import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runApplication } from "../../src/application.ts";
import { DAY_MS, JOB_TYPE, MAX_GROUP_SIZE } from "../../src/constants.ts";
import { dispatch } from "../../src/conversation/dispatcher.ts";
import { type Processor, type Task, validateResult } from "../../src/conversation/processor.ts";
import { startQueue } from "../../src/conversation/queue.ts";
import { DEFAULT_POLICY } from "../../src/preferences.ts";
import { type ConversationIdentity, Storage } from "../../src/storage/index.ts";
import { migrate, migrations } from "../../src/storage/migrations.ts";
import { createTelegramTransport, type TelegramTransport } from "../../src/telegram/api.ts";
import { normalizeBatch } from "../../src/telegram/normalize.ts";
import { validEnvironment } from "../config-fixture.ts";

const base = 1700000000000;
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
  const first = queue.takePart(base + 1000, []).part;
  if (!first) {
    throw new Error("missing first");
  }
  expect(queue.takePart(base + 1000, []).part).toBeUndefined();
  queue.delivered(first, { state: "confirmed", messageId: "10", text: "one" }, base + 1000);
  restart();
  const restored = storage.queue(options);
  expect(restored.takePart(base + 1200, []).part).toBeUndefined();
  const second = restored.takePart(base + 1500, []).part;
  if (!second) {
    throw new Error("missing second");
  }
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
  const part = queue.takePart(base + 1000, []).part;
  if (!part) {
    throw new Error("missing part");
  }
  const fake = vi.fn(async () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 2 }, description: "hidden" }));
  const transport = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, fake);
  const result = await dispatch(part, transport, signal);
  expect(result).toEqual({ state: "refused", retryMs: 2000 });
  queue.delivered(part, result, base + 1000);
  expect(queue.takePart(base + 2999, [])).toEqual({ at: base + 3000 });
  const retry = queue.takePart(base + 3000, []).part;
  if (!retry) {
    throw new Error("missing retry");
  }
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
  const part = queue.takePart(base + 1000, []).part;
  if (!part) {
    throw new Error("missing");
  }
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
  const first = queue.takePart(base + 1000, []).part;
  if (!first) {
    throw new Error("missing");
  }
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
  const part = queue.takePart(base + 1000, []).part;
  if (!part) {
    throw new Error("missing");
  }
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
    .mockReturnValueOnce(first.promise)
    .mockReturnValue(pending.promise);
  const environment = { ...validEnvironment, TELEGRAM_OWNER_USER_ID: "100", SQLITE_PATH: path, CONVERSATION_MERGE_WINDOW_MS: "10" };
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
  expect(getUpdates).toHaveBeenCalledTimes(3);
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
  expect(storage.diagnostics().schemaVersion).toBe(5);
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
  const part = queue.takePart(base + 1000, []).part;
  if (!part) {
    throw new Error("missing part");
  }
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
  const part = prepare(task).takePart(base + 1000, []).part;
  if (!part) {
    throw new Error("missing part");
  }
  const transport = createTelegramTransport(validEnvironment.TELEGRAM_BOT_TOKEN, async () =>
    Response.json({ ok: false, error_code: code, parameters: { retry_after: seconds }, description: "private" }),
  );
  expect(await dispatch(part, transport, signal)).toEqual({ state: code === 500 ? "uncertain" : "refused" });
});

test("network abort after calling Telegram preserves uncertainty", async () => {
  incoming(1);
  const task = reserve();
  const queue = prepare(task);
  const part = queue.takePart(base + 1000, []).part;
  if (!part) {
    throw new Error("missing part");
  }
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
  const part = queue.takePart(base + 1000, []).part;
  if (!part) {
    throw new Error("missing part");
  }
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
  const transport: TelegramTransport = { getMe, getUpdates: (_, abort) => new Promise((resolve) => abort.addEventListener("abort", () => resolve([]), { once: true })) };
  const running = runApplication({ environment, processors: { ordinary_text: async () => ({ kind: "none" }) }, log: () => {}, error, transportFactory: () => transport });
  await vi.advanceTimersByTimeAsync(1010);
  expect(await running).toBe(1);
  expect(error.mock.calls).toEqual([["Telegram gateway: queue storage failure"]]);
});

const DELIVERY_TIME = base + 1000;
const CONFIRMED = { state: "confirmed", messageId: "91", text: "delivered" } as const;

function take(at = DELIVERY_TIME) {
  const part = storage.queue(options).takePart(at, []).part;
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
