import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { loadConfig } from "../../src/config/index.ts";
import { type ConversationIdentity, Storage } from "../../src/storage/index.ts";
import { createTelegramTransport } from "../../src/telegram/api.ts";
import type { InlineAction } from "../../src/telegram/events.ts";
import { TelegramGateway } from "../../src/telegram/index.ts";
import { normalizeBatch } from "../../src/telegram/normalize.ts";
import { reactToOrdinaryMessage } from "../../src/telegram/reactions.ts";
import { validEnvironment } from "../config-fixture.ts";

const owner = { id: 100, is_bot: false };
const peer = { id: 200, is_bot: false };
const now = 1700000000000;
const signal = new AbortController().signal;
let storage: Storage;
let temporaryDirectory: string;
let databasePath: string;
let offset: string | undefined;

beforeEach(() => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "iigorbot-modes-"));
  databasePath = join(temporaryDirectory, "modes.sqlite");
  storage = Storage.open(databasePath);
  offset = undefined;
});

afterEach(() => {
  storage.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

function commit(updates: unknown[], time = now) {
  const actions: InlineAction[] = [];
  const batch = normalizeBatch(updates, "42", "100", time);
  const cursor = storage.commitUpdates("42", offset, batch, time, { epoch: 0, recover: false, actions });

  offset = cursor.last_committed_offset;

  return actions;
}

function identity(scope = "200", connection = "biz"): ConversationIdentity {
  return { bot_id: "42", mode: "business", connection_id: connection, scope_id: scope };
}

function allow(scope = "200", connection = "biz") {
  const chat = storage.createConversation(identity(scope, connection), now);
  storage.saveSettings({ conversation_id: chat.id, allow_auto: true, owner_pause: false, style: {}, retention: {}, tool_policy: { web_search: false, read_page: false, deepl: false } });
  return chat.id;
}

function connection(update_id: number, enabled = true, can_reply?: boolean, user = owner, id = "biz") {
  return { update_id, business_connection: { id, user, is_enabled: enabled, rights: can_reply === undefined ? {} : { can_reply } } };
}

function businessUpdate(update_id: number, message_id: number, from = peer, text = "hi", id = "biz", chatId = 200, kind = "business_message") {
  return { update_id, [kind]: { message_id, business_connection_id: id, chat: { id: chatId, type: "private" }, from, text, date: now / 1000 } };
}

function query(update_id: number, text = "<query>", from = owner) {
  return { update_id, inline_query: { id: `query-${update_id}`, from, query: text } };
}

function chosen(update_id: number, result_id: string, inline_message_id: string, from = owner, text = "<query>") {
  return { update_id, chosen_inline_result: { result_id, inline_message_id, from, query: text } };
}

test("business fails closed; owner rights and explicit settings required; ordered revocation cancels work", () => {
  const chat = allow();

  commit([businessUpdate(1, 1), connection(2, true, true, peer), businessUpdate(3, 2), connection(4, true), businessUpdate(5, 3)]);
  expect(storage.history(chat)).toEqual([]);

  commit([connection(6, true, true), businessUpdate(7, 4), businessUpdate(8, 5, { id: 201, is_bot: false }, "unknown", "biz", 201)]);
  expect(storage.history(chat)).toHaveLength(1);
  expect(storage.businessReplyAllowed(identity(), "100", now + 1000)).toBe(true);
  expect(storage.businessReplyAllowed(identity(), "100", now + 86400000)).toBe(false);

  const key = JSON.stringify([chat, "4"]);
  expect(storage.getJob(key)?.status).toBe("queued");

  commit([connection(9, true, false), businessUpdate(10, 6)]);
  expect(storage.getJob(key)?.status).toBe("cancelled");
  expect(storage.history(chat)).toHaveLength(1);

  commit([connection(11, true, true), businessUpdate(12, 7)]);
  expect(storage.getJob(key)?.status).toBe("cancelled");
  expect(storage.history(chat)).toHaveLength(2);
});

test("manual, edit, delete, duplicates and distinct Business connections", () => {
  const firstDialogId = allow();
  const otherConnectionId = allow("200", "other");
  const otherPeerId = allow("201");

  commit([
    connection(1, true, true),
    connection(2, true, true, owner, "other"),
    businessUpdate(3, 1),
    businessUpdate(4, 1, peer, "other", "other"),
    businessUpdate(5, 1, { id: 201, is_bot: false }, "different", "biz", 201),
  ]);

  expect(storage.history(firstDialogId)).toHaveLength(1);
  expect(storage.history(otherConnectionId)).toHaveLength(1);
  expect(storage.history(otherPeerId)).toHaveLength(1);

  commit([businessUpdate(6, 2, owner), businessUpdate(6, 2, owner)]);
  expect(storage.getConversation(identity())?.generation).toBe(1);
  expect(storage.getJob(JSON.stringify([firstDialogId, "1"]))?.status).toBe("cancelled");

  commit([businessUpdate(7, 1, peer, "edited", "biz", 200, "edited_business_message")]);
  expect(storage.history(firstDialogId)[0]?.content).toBe("edited");

  commit([{ update_id: 8, deleted_business_messages: { business_connection_id: "biz", chat: { id: 200, type: "private" }, message_ids: [1, 999] } }]);
  expect(storage.history(firstDialogId)).toEqual([]);
  expect(storage.history(otherConnectionId)[0]?.content).toBe("other");

  commit([businessUpdate(9, 1)]);
  expect(storage.history(firstDialogId)).toEqual([]);
});

test("automated Business message does not create job or invalidate generation", () => {
  const chat = allow();

  commit([connection(1, true, true), businessUpdate(2, 1)]);
  const raw = businessUpdate(3, 2, owner);
  commit([
    {
      ...raw,
      business_message: {
        message_id: 2,
        business_connection_id: "biz",
        chat: { id: 200, type: "private" },
        from: owner,
        text: "outgoing",
        date: now / 1000,
        sender_business_bot: { id: 42, is_bot: true },
      },
    },
  ]);
  expect(storage.history(chat)).toHaveLength(1);
  expect(storage.getConversation(identity())?.generation).toBe(0);
});

test("inline correlation survives restart, checks owner/query/id and expiry; distinct sends accepted", () => {
  const actions = commit([query(1), query(2, ""), query(3, "private", peer)]);
  expect(actions[1]).toEqual({ kind: "answer", queryId: "query-2" });
  expect(actions[2]).toEqual({ kind: "answer", queryId: "query-3" });
  const action = actions[0];
  if (action?.kind !== "answer" || !action.resultId) {
    throw new Error("missing result");
  }
  const id = action.resultId;
  expect(id.length).toBeLessThanOrEqual(64);
  const inline: ConversationIdentity = { bot_id: "42", mode: "inline", connection_id: "", scope_id: "100" };
  expect(storage.getConversation(inline)).toBeUndefined();
  storage.close();
  storage = Storage.open(databasePath);

  const rejected = [chosen(4, "fake", "bad1"), chosen(5, id, "bad2", peer), chosen(6, id, "bad3", owner, "wrong")];
  const accepted = [chosen(7, id, "good"), chosen(8, id, "good"), chosen(9, id, "good2")];

  commit([...rejected, ...accepted]);

  const chat = storage.getConversation(inline);
  if (!chat) {
    throw new Error("missing chat");
  }
  expect(storage.history(chat.id).map((telegramMessage) => telegramMessage.source_message_id)).toEqual(["good", "good2"]);
  expect(storage.getJob(JSON.stringify([chat.id, "good"]))?.payload).toMatchObject({ inline_message_id: "good" });
  commit([chosen(10, id, "expired")], now + 16 * 60000);
  expect(storage.history(chat.id)).toHaveLength(2);
});

test("reaction transport uses exactly one emoji, explicitly refuses Business and Inline", async () => {
  const fake = vi.fn(async (_url: string | URL, options: unknown) => {
    expect(options).toMatchObject({ method: "POST" });
    return Response.json({ ok: true, result: true });
  });
  const transport = createTelegramTransport("42:synthetic", fake);
  expect(await transport.setMessageReaction({ mode: "ordinary", chatId: "100", messageId: "1" }, "🔥", signal)).toBe(true);
  expect(fake.mock.calls[0]?.[1]).toMatchObject({ body: expect.stringContaining('"is_big":false') });
  expect(fake.mock.calls[0]?.[1]).toMatchObject({ body: expect.stringContaining('"reaction":[{"type":"emoji","emoji":"🔥"}]') });
  expect(await transport.setMessageReaction({ mode: "business", chatId: "100", messageId: "1", connectionId: "biz" }, "🔥", signal)).toBe(false);
  expect(await transport.setMessageReaction({ mode: "inline", inlineId: "1" }, "🔥", signal)).toBe(false);
  expect(fake).toHaveBeenCalledTimes(1);
});

test("reaction guard checks global switch, generation, ownership, dedup and emoji", async () => {
  commit([{ update_id: 1, message: { message_id: 1, from: owner, chat: { id: 100, type: "private" }, text: "hello" } }]);
  const dest: ConversationIdentity = { bot_id: "42", mode: "ordinary", connection_id: "", scope_id: "100" };
  const transport = { setMessageReaction: vi.fn(async () => true) };
  const policy = { reactionsEnabled: true, reactionProbability: 1 };

  function apply(generation: number, emoji: unknown, ownerId = "100", settings = policy) {
    return reactToOrdinaryMessage(storage, transport, settings, ownerId, dest, "1", generation, emoji, signal);
  }

  expect(await apply(0, "🔥", "100", { ...policy, reactionsEnabled: false })).toBe(false);
  expect(await apply(1, "🔥")).toBe(false);
  expect(await apply(0, "🔥", "101")).toBe(false);
  expect(await apply(0, "😂")).toBe(false);
  expect(await apply(0, "🔥")).toBe(true);
  expect(await apply(0, "👍")).toBe(false);
  expect(transport.setMessageReaction).toHaveBeenCalledOnce();
});

test.each(["0", "1", "0.7"])("reaction probability accepts %s", (value) => {
  expect(loadConfig({ ...validEnvironment, CONVERSATION_REACTION_PROBABILITY: value }).conversation.reactionProbability).toBe(Number(value));
});

test.each(["-0.1", "1.1", "abc", ""])("reaction probability rejects %s", (value) => {
  expect(() => loadConfig({ ...validEnvironment, CONVERSATION_REACTION_PROBABILITY: value })).toThrow("CONVERSATION_REACTION_PROBABILITY");
});

test("inline callback is informational, checks owner, result and destination and never creates another job", () => {
  const first = commit([query(1)])[0];
  if (first?.kind !== "answer" || !first.resultId) {
    throw new Error("missing result");
  }
  const id = first.resultId;
  commit([chosen(2, id, "inline")]);
  function callback(update_id: number, from = owner, data = id, inline_message_id = "inline") {
    return { update_id, callback_query: { id: String(update_id), from, data, inline_message_id } };
  }
  const actions = commit([callback(3), callback(4, peer), callback(5, owner, id, "forged"), callback(6, owner, "bad"), callback(6, owner, "bad")]);
  expect(actions).toEqual([
    { kind: "callback", callbackId: "3", valid: true },
    { kind: "callback", callbackId: "4", valid: false },
    { kind: "callback", callbackId: "5", valid: false },
    { kind: "callback", callbackId: "6", valid: false },
  ]);
  const conversation = storage.getConversation({ bot_id: "42", mode: "inline", connection_id: "", scope_id: "100" });
  if (!conversation) {
    throw new Error("missing dialog");
  }
  expect(storage.history(conversation.id)).toHaveLength(1);
  expect(commit([callback(7)], now + 16 * 60000)).toEqual([{ kind: "callback", callbackId: "7", valid: false }]);
});

test("different bot identity does not inherit Business connection", () => {
  commit([connection(1, true, true)]);
  expect(storage.getBusinessConnection("42", "biz")?.rights.can_reply).toBe(true);
  expect(storage.getBusinessConnection("43", "biz")).toBeUndefined();
});

test("revocation atomically cancels pending outbox and repeat revocation is idempotent", () => {
  const chat = allow();

  commit([connection(1, true, true), businessUpdate(2, 1)]);
  const job = storage.getJob(JSON.stringify([chat, "1"]));
  if (!job) {
    throw new Error("missing job");
  }
  storage.addOutbox({
    id: "part",
    job_id: job.id,
    part: 0,
    destination: identity(),
    content: "synthetic",
    state: "pending",
    attempts: 0,
    telegram_message_id: null,
    sent_at: null,
    generation: job.generation,
  });
  commit([connection(3, false, true), connection(4, false, true)]);
  expect(storage.getOutbox(job.id)[0]?.state).toBe("cancelled");
  expect(storage.getConversation(identity())?.generation).toBe(1);
});

test("transport separates outgoing destinations, inline caching and safe non-retry", async () => {
  const calls: { method: string; body: unknown }[] = [];
  const fake = vi.fn(async (url: string | URL, options: unknown) => {
    if (!options || typeof options !== "object" || !("body" in options) || typeof options.body !== "string") {
      throw new Error("invalid mock");
    }
    calls.push({ method: String(url).split("/").at(-1) ?? "", body: JSON.parse(options.body) });
    return Response.json({ ok: true, result: true });
  });
  const transport = createTelegramTransport("42:synthetic", fake);
  await transport.sendMessage({ mode: "ordinary", chatId: "100" }, "hello", signal);
  await transport.sendMessage({ mode: "business", chatId: "200", connectionId: "biz" }, "hello", signal);
  await transport.editInlineMessage("inline", "hello", signal);
  await transport.answerInlineQuery("query", [], signal);
  await transport.answerCallbackQuery("callback", signal);
  expect(calls).toEqual([
    { method: "sendMessage", body: { chat_id: "100", text: "hello" } },
    { method: "sendMessage", body: { chat_id: "200", business_connection_id: "biz", text: "AI-ассистент: hello" } },
    { method: "editMessageText", body: { inline_message_id: "inline", text: "hello" } },
    { method: "answerInlineQuery", body: { inline_query_id: "query", results: [], cache_time: 0, is_personal: true } },
    { method: "answerCallbackQuery", body: { callback_query_id: "callback" } },
  ]);
  fake.mockRejectedValueOnce(new Error("synthetic-secret"));
  await expect(transport.sendMessage({ mode: "ordinary", chatId: "100" }, "hello", signal)).rejects.toThrow("uncertain");
  expect(fake).toHaveBeenCalledTimes(6);
  fake.mockResolvedValueOnce(Response.json({ ok: false, error_code: 400, description: "synthetic-secret" }));
  expect(await transport.setMessageReaction({ mode: "ordinary", chatId: "100", messageId: "1" }, "🔥", signal)).toBe(false);
  expect(fake).toHaveBeenCalledTimes(7);
});

test("ordinary media captions and commands cannot create AI jobs or reaction claims", () => {
  const make = (update_id: number, message_id: number, text: string, extra = {}) => ({ update_id, message: { message_id, chat: { id: 100, type: "private" }, from: owner, text, ...extra } });
  commit([make(1, 1, "/start"), make(2, 2, "caption", { photo: [] }), make(3, 3, "real")]);
  const dest: ConversationIdentity = { bot_id: "42", mode: "ordinary", connection_id: "", scope_id: "100" };
  const chat = storage.getConversation(dest);
  if (!chat) {
    throw new Error("missing chat");
  }
  expect(storage.history(chat.id)).toHaveLength(1);
  expect(storage.claimOrdinaryReaction(dest, "1", 0)).toBe(false);
  expect(storage.claimOrdinaryReaction(dest, "2", 0)).toBe(false);
  storage.incrementGeneration(chat.id, now);
  expect(storage.claimOrdinaryReaction(dest, "3", 0)).toBe(false);
});

test("single Gateway answers personal Inline placeholder after committing and accepts feedback, no real API", async () => {
  const abort = new AbortController();
  let resultId = "";
  let count = 0;
  const gateway = new TelegramGateway({
    storage,
    ownerId: "100",
    now: () => now,
    transport: {
      getMe: async () => ({ id: 42, is_bot: true, first_name: "Mock", username: "mock_bot" }),
      getUpdates: async () => {
        count++;
        if (count === 1) {
          return [query(1)];
        }
        if (count === 2) {
          return [chosen(2, resultId, "inline"), { update_id: 3, callback_query: { id: "cb", from: owner, data: resultId, inline_message_id: "inline" } }];
        }
        abort.abort();
        return [];
      },
      answerInlineQuery: async (id, results) => {
        expect(storage.getCursor("42")?.last_committed_offset).toBe("2");
        expect(id).toBe("query-1");
        expect(results).toHaveLength(1);
        expect(results[0]?.input_message_content).toEqual({ message_text: "⏳ Готовлю ответ…" });
        resultId = results[0]?.id ?? "";
        expect(results[0]?.reply_markup).toEqual({ inline_keyboard: [[{ text: "Ожидайте ответ", callback_data: resultId }]] });
        return true;
      },
      answerCallbackQuery: async (id) => {
        expect(storage.getCursor("42")?.last_committed_offset).toBe("4");
        expect(id).toBe("cb");
        return true;
      },
    },
  });
  await gateway.run(abort.signal);
  const conversation = storage.getConversation({ bot_id: "42", mode: "inline", connection_id: "", scope_id: "100" });
  expect(conversation).toBeDefined();
  expect(resultId).not.toBe("");
  if (conversation) {
    expect(storage.history(conversation.id)).toHaveLength(1);
  }
});

test.each(["valid", "wrong-owner", "wrong-id", "disabled"])("verifies persisted Business rights before queue startup: %s", async (scenario) => {
  const id = allow();
  commit([connection(1, true, true), businessUpdate(2, 1)]);
  const controller = new AbortController();
  const getBusinessConnection = vi.fn(async () => ({
    id: scenario === "wrong-id" ? "other" : "biz",
    user: scenario === "wrong-owner" ? peer : owner,
    is_enabled: scenario !== "disabled",
    rights: { can_reply: true },
  }));
  let polls = 0;
  const gateway = new TelegramGateway({
    storage,
    ownerId: "100",
    now: () => now,
    transport: {
      getMe: async () => ({ id: 42, is_bot: true, first_name: "Mock", username: "mock_bot" }),
      getUpdates: async () => {
        if (++polls === 3) {
          controller.abort();
        }
        return [];
      },
      getBusinessConnection,
    },
  });
  if (scenario.startsWith("wrong")) {
    await expect(gateway.run(controller.signal)).rejects.toThrow("business access not verified");
  } else {
    await gateway.run(controller.signal);
    expect(storage.getJob(JSON.stringify([id, "1"]))?.status).toBe(scenario === "disabled" ? "cancelled" : "queued");
  }
  expect(getBusinessConnection).toHaveBeenCalledOnce();
});

test("Business verification transport passes the exact connection identifier", async () => {
  const fetch = vi.fn(async (_url: string | URL, _options: unknown) => Response.json({ ok: true, result: { id: "biz", user: owner, is_enabled: true } }));
  const transport = createTelegramTransport("42:synthetic", fetch);
  expect(await transport.getBusinessConnection("biz", signal)).toMatchObject({ id: "biz" });
  expect(String(fetch.mock.calls[0]?.[0])).toContain("getBusinessConnection");
});
