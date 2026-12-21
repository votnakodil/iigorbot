import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type ConversationIdentity, Storage } from "../../src/storage/index.ts";
import { migrate, migrations } from "../../src/storage/migrations.ts";
import { createTelegramTransport } from "../../src/telegram/api.ts";
import { type AdminResponse, DEFAULT_POLICY, probabilityAllows } from "../../src/telegram/commands.ts";
import type { InlineAction } from "../../src/telegram/events.ts";
import { TelegramGateway } from "../../src/telegram/index.ts";
import { normalizeBatch } from "../../src/telegram/normalize.ts";
import { reactToOrdinaryMessage } from "../../src/telegram/reactions.ts";

const owner = { id: 100, is_bot: false, first_name: "Owner" };
const bot = { id: 42, is_bot: true, first_name: "Mock", username: "mock_bot" };
const peer = { id: 200, is_bot: false, first_name: "Guest" };
const now = 1_700_000_000_000;
const ALWAYS_REACT = { reactionsEnabled: true, reactionProbability: 1 };

const ordinary: ConversationIdentity = { bot_id: "42", mode: "ordinary", connection_id: "", scope_id: "100" };
const business: ConversationIdentity = { bot_id: "42", mode: "business", connection_id: "biz", scope_id: "200" };

let temporaryDirectory: string;
let databasePath: string;
let storage: Storage;
let sequence: number;
let offset: string | undefined;
let time: number;
let policy = DEFAULT_POLICY;
let menu: AdminResponse | undefined;
let menuId: number;

beforeEach(() => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "iigorbot-commands-"));
  databasePath = join(temporaryDirectory, "test.sqlite");
  storage = Storage.open(databasePath);

  sequence = 0;
  offset = undefined;
  time = now;
  menu = undefined;
  menuId = 1000;
  policy = DEFAULT_POLICY;
});

afterEach(() => {
  storage.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function restart() {
  storage.close();
  storage = Storage.open(databasePath);
}

function commit(updates: unknown[]) {
  const actions: InlineAction[] = [];
  const batch = normalizeBatch(updates, "42", "100", time, "mock_bot");
  const cursor = storage.commitUpdates("42", offset, batch, time, { epoch: 0, recover: false, actions, policy });
  offset = cursor.last_committed_offset;

  for (const action of actions) {
    if (action.kind !== "admin_send" && action.kind !== "admin_edit") {
      continue;
    }

    menu = action;
    if (action.kind === "admin_send") {
      menuId++;

      if (action.token) {
        storage.bindAdminMenu("42", "100", action.token, String(menuId));
      }
    }
  }

  return actions;
}

function messageUpdate(text?: string, extra: Record<string, unknown> = {}, from = owner, chatType = "private") {
  const id = ++sequence;
  return { update_id: id, message: { message_id: id, chat: { id: from.id, type: chatType }, from, ...(text === undefined ? {} : { text }), ...extra } };
}

function runCommand(text: string) {
  const length = text.split(" ")[0]?.length;
  const entity = { type: "bot_command", offset: 0, length };
  const command = messageUpdate(text, { entities: [entity] });

  return commit([command]);
}

function callback(data: string, id = menuId, from = owner, chatId = 100, sender = bot, extra = {}) {
  return { update_id: ++sequence, callback_query: { id: String(sequence), from, data, message: { message_id: id, chat: { id: chatId, type: "private" }, from: sender, ...extra } } };
}

function data(label: string) {
  const buttons = menu?.keyboard.inline_keyboard.flat();
  const button = buttons?.find((candidate) => "callback_data" in candidate && candidate.text === label);

  if (!button || !("callback_data" in button)) {
    throw new Error(`missing ${label}`);
  }
  return button.callback_data;
}

function click(label: string) {
  return commit([callback(data(label))]);
}

function connection(enabled = true, can_reply = true) {
  return { update_id: ++sequence, business_connection: { id: "biz", user: owner, is_enabled: enabled, rights: { can_reply } } };
}

function incoming(text: string, id = ++sequence) {
  return { update_id: sequence, business_message: { message_id: id, chat: { id: 200, type: "private" }, from: peer, business_connection_id: "biz", date: Math.floor(time / 1000), text } };
}

function chat() {
  const conversation = storage.getConversation(ordinary);
  if (!conversation) {
    throw new Error("missing ordinary");
  }
  return conversation;
}

function jobCount() {
  using database = new Database(databasePath);
  return database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count;
}

test("start and settings respond once, owner commands with username, other bot and unknown commands", () => {
  const update = messageUpdate("/start@mock_bot", { entities: [{ type: "bot_command", offset: 0, length: 15 }] });

  expect(commit([update])[0]).toMatchObject({ kind: "admin_send", text: expect.stringContaining("Привет") });
  expect(commit([update])).toEqual([]);
  expect(storage.history(chat().id)).toEqual([]);
  expect(jobCount()).toBe(0);

  expect(runCommand("/settings@another_bot")).toEqual([]);
  expect(runCommand("/unknown")[0]).toMatchObject({ text: expect.stringContaining("Неизвестная") });
  expect(runCommand("/settings")[0]).toMatchObject({ text: expect.stringContaining("70%") });

  expect(commit([messageUpdate("/clear", {}, peer), messageUpdate("/settings", {}, owner, "group")])).toEqual([]);
  expect(jobCount()).toBe(0);
});

test("menu callbacks bind exact message, owner, bot, expiry, one-time token, and UTF-8 size", () => {
  runCommand("/settings");
  const token = data("❤️ Реакции");

  for (const unauthorizedUpdate of [
    callback(token, menuId + 1),
    callback(token, menuId, peer),
    callback(token, menuId, owner, 200),
    callback(token, menuId, owner, 100, { ...bot, id: 43 }),
    callback(token, menuId, owner, 100, bot, { business_connection_id: "biz" }),
    callback("ig:fake:0"),
  ]) {
    expect(commit([unauthorizedUpdate])).toEqual([{ kind: "callback", callbackId: unauthorizedUpdate.callback_query.id, valid: false }]);
  }

  const valid = callback(token);
  expect(commit([valid])).toMatchObject([
    { kind: "callback", valid: true },
    { kind: "admin_edit", text: expect.stringContaining("70%") },
  ]);
  expect(commit([valid])).toEqual([]);
  expect(commit([callback(token)])).toMatchObject([{ kind: "callback", valid: false }]);
  const stale = data("25%");
  time += 16 * 60000;
  expect(commit([callback(stale)])).toMatchObject([{ kind: "callback", valid: false }]);
  expect(storage.getPreferences("42", "100").reactionProbability).toBeNull();
  expect(Buffer.byteLength(token)).toBeLessThanOrEqual(64);
});
test("preferences persist, global reaction disable wins and defaults restore", async () => {
  runCommand("/settings");
  click("❤️ Реакции");
  click("25%");
  expect(menu?.text).toContain("25%");
  click("Отключить");
  expect(storage.getPreferences("42", "100")).toMatchObject({ reactionsEnabled: false, reactionProbability: 0.25 });
  restart();

  const newMessage = messageUpdate("Hello");
  commit([newMessage]);
  const transport = { setMessageReaction: vi.fn(async () => true) };
  const messageId = String(newMessage.message.message_id);
  const signal = new AbortController().signal;

  const sent = await reactToOrdinaryMessage(storage, transport, ALWAYS_REACT, "100", ordinary, messageId, 0, "🔥", signal);

  expect(sent).toBe(false);
  expect(transport.setMessageReaction).not.toHaveBeenCalled();

  click("По умолчанию");

  expect(storage.getPreferences("42", "100")).toMatchObject({ reactionsEnabled: null, reactionProbability: null });
  policy = { ...DEFAULT_POLICY, reactionsEnabled: false };
  runCommand("/settings");
  click("❤️ Реакции");
  click("Включить");
  expect(menu?.text).toContain("Глобально отключены");
});

test("business discovery does not retain denied text, menu grants and forbids prospectively", () => {
  commit([connection(), incoming("private denied")]);
  const conversation = storage.getConversation(business);
  if (!conversation) {
    throw new Error("missing business");
  }

  expect(storage.history(conversation.id)).toEqual([]);
  expect(jobCount()).toBe(0);

  runCommand("/settings");
  click("👥 Business-диалоги");
  expect(menu?.text).toContain("только разрешённые");

  click("⛔ Guest");
  click("Разрешить");
  commit([incoming("new allowed")]);

  const history = storage.history(conversation.id);
  expect(history.map((message) => message.content)).toEqual(["new allowed"]);

  const job = storage.getJob(history[0]?.turn_id ?? "");
  expect(job?.status).toBe("queued");

  click("Запретить");
  expect(storage.getJob(job?.id ?? "")?.status).toBe("cancelled");

  commit([incoming("later denied")]);
  expect(storage.history(conversation.id)).toHaveLength(1);

  restart();
  expect(storage.getSettings(conversation.id)?.allow_auto).toBe(false);
});

test("business all policy must be explicit and individual denial wins", () => {
  commit([connection(), incoming("not stored")]);
  runCommand("/settings");
  click("👥 Business-диалоги");
  click("Все доступные");
  expect(storage.getPreferences("42", "100").businessAll).toBe(true);
  commit([incoming("all allowed")]);
  const conversation = storage.getConversation(business);
  if (!conversation) {
    throw new Error("missing");
  }
  expect(storage.history(conversation.id)).toHaveLength(1);
  click("✅ Guest");
  click("Запретить");
  commit([incoming("explicit denied")]);
  expect(storage.history(conversation.id)).toHaveLength(1);
});

test("transcription waits, survives restart, claims one media job, cancel and expiry", () => {
  runCommand("/transcribe");
  restart();
  const audio = messageUpdate(undefined, { voice: { file_id: "synthetic-voice", duration: 12 } });
  expect(commit([audio])[0]).toMatchObject({ text: expect.stringContaining("принято в очередь") });
  expect(commit([audio])).toEqual([]);
  const conversation = chat();
  expect(storage.getJob(JSON.stringify([conversation.id, String(audio.message.message_id), "transcribe"]))?.payload).toEqual({
    file_id: "synthetic-voice",
    kind: "voice",
    messageId: String(audio.message.message_id),
    duration: 12,
  });
  runCommand("/transcribe");
  runCommand("/cancel");
  commit([messageUpdate(undefined, { audio: { file_id: "cancelled" } })]);
  runCommand("/transcribe");
  time += 16 * 60000;
  commit([messageUpdate(undefined, { audio: { file_id: "expired" } })]);
  expect(jobCount()).toBe(3);
});

test("reply transcription accepts owner media, rejects reply from other users", () => {
  const media = { message_id: 555, chat: { id: 100, type: "private" }, from: owner, audio: { file_id: "synthetic-file", file_size: 100, duration: 9 } };
  commit([messageUpdate("/transcribe", { reply_to_message: media })]);
  expect(storage.getJob(JSON.stringify([chat().id, "555", "transcribe"]))?.payload).toMatchObject({ file_id: "synthetic-file", file_size: 100 });
  commit([messageUpdate("/transcribe", { reply_to_message: { ...media, from: peer, message_id: 556 } })]);
  expect(jobCount()).toBe(1);
});

test("clear requires one-time confirmation, scrubs payload/outbox and preserves settings/technical ids", () => {
  const inputMessage = messageUpdate("user content");
  commit([inputMessage]);
  const conversation = chat();
  const job = storage.getJob(JSON.stringify([conversation.id, String(inputMessage.message.message_id)]));
  if (!job) {
    throw new Error("missing job");
  }
  storage.addOutbox({
    id: "out",
    job_id: job.id,
    part: 0,
    destination: ordinary,
    content: "AI private",
    state: "pending",
    attempts: 0,
    telegram_message_id: null,
    sent_at: null,
    generation: job.generation,
  });
  runCommand("/clear");
  const confirm = data("Подтвердить очистку");
  expect(storage.history(conversation.id)).toHaveLength(1);
  const pressed = callback(confirm);
  commit([pressed]);
  expect(storage.history(conversation.id)).toEqual([]);
  expect(storage.getJob(job.id)).toMatchObject({ payload: {}, status: "cancelled" });
  expect(storage.getOutbox(job.id)[0]).toMatchObject({ content: "", state: "cancelled" });
  expect(storage.getConversation(ordinary)?.generation).toBe(1);
  expect(commit([pressed])).toEqual([]);
  expect(commit([callback(confirm)])).toMatchObject([{ kind: "callback", valid: false }]);
  commit([inputMessage]);
  expect(storage.history(conversation.id)).toEqual([]);
  expect(storage.hasUpdate("42", String(inputMessage.update_id))).toBe(true);
});

test("clear all removes inline correlation even without an Inline conversation; other bot unaffected", () => {
  const other = storage.createConversation({ ...ordinary, bot_id: "43" }, time);
  storage.addMessage({ conversation_id: other.id, role: "user", source_update_id: "1", source_message_id: "1", content: "other", created_at: time, turn_id: "t" });
  const id = ++sequence;
  commit([{ update_id: id, inline_query: { id: "q", from: owner, query: "secret query" } }]);
  runCommand("/settings");
  click("🧠 Память");
  click("Вся память");
  click("Подтвердить очистку");
  using database = new Database(databasePath);
  expect(database.prepare("SELECT COUNT(*) AS count FROM inline_queries WHERE bot_id='42'").get()?.count).toBe(0);
  expect(storage.history(other.id)[0]?.content).toBe("other");
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("probability sample is fixed and stable at 70%, with endpoints and invalid values", () => {
  const ids = Array.from({ length: 10000 }, (_, index) => ["42", "ordinary", "", "fixed-conversation", String(index), "0"]);

  const count = ids.filter((id) => probabilityAllows(id, 0.7)).length;

  expect(count).toBe(6962);
  expect(count).toBeGreaterThan(6800);
  expect(count).toBeLessThan(7200);
  expect(ids.every((id) => probabilityAllows(id, 1))).toBe(true);
  expect(ids.every((id) => !probabilityAllows(id, 0))).toBe(true);
  expect(probabilityAllows(ids[0] ?? [], NaN)).toBe(false);
  expect(probabilityAllows(ids[0] ?? [], 1.1)).toBe(false);
});

test("decision persisted across restart and generation invalidation", () => {
  const inputMessage = messageUpdate("hello");
  commit([inputMessage]);
  const id = String(inputMessage.message.message_id);
  const result = storage.reactionDecision(ordinary, id, 0, 0.7);

  restart();

  expect(storage.reactionDecision(ordinary, id, 0, result ? 0.01 : 1)).toBe(result);

  storage.clearHistory(chat().id, time);
  expect(storage.reactionDecision(ordinary, id, 0, 1)).toBe(false);
});

test("gateway sends menu after commit, binds the actual returned message and edits on callback", async () => {
  const controller = new AbortController();
  let calls = 0;
  let actionData = "";
  const send = vi.fn(async (_id: string, _text: string, keyboard: AdminResponse["keyboard"]) => {
    expect(storage.getCursor("42")?.last_committed_offset).toBe("2");
    const button = keyboard.inline_keyboard.flat().find((candidate) => candidate.text === "❤️ Реакции");
    if (!button || !("callback_data" in button)) {
      throw new Error("missing callback");
    }
    actionData = button.callback_data;
    return { message_id: 700, chat: { id: 100, type: "private" } };
  });
  const edit = vi.fn(async () => true);
  const ack = vi.fn(async () => true);
  await new TelegramGateway({
    storage,
    ownerId: "100",
    now: () => time,
    transport: {
      getMe: async () => bot,
      getUpdates: async () => {
        calls++;
        if (calls === 1) {
          return [messageUpdate("/settings")];
        }
        if (calls === 2) {
          return [callback(actionData, 700)];
        }
        controller.abort();
        return [];
      },
      sendAdminMessage: send,
      editAdminMessage: edit,
      answerCallbackQuery: ack,
    },
  }).run(controller.signal);
  expect(send).toHaveBeenCalledOnce();
  expect(edit).toHaveBeenCalledOnce();
  expect(ack).toHaveBeenCalledOnce();
  expect(edit.mock.calls[0]).toBeDefined();
});
test("admin transport uses ordinary chat id and keyboard, edit not modified is safe", async () => {
  const fake = vi.fn(async () => Response.json({ ok: true, result: { message_id: 1, chat: { id: 100, type: "private" } } }));
  const transport = createTelegramTransport("42:synthetic", fake);
  const signal = new AbortController().signal;
  await transport.sendAdminMessage("100", "text", { inline_keyboard: [] }, signal);
  fake.mockResolvedValueOnce(Response.json({ ok: false, error_code: 400, description: "Bad Request: message is not modified" }));
  expect(await transport.editAdminMessage("100", 1, "text", { inline_keyboard: [] }, signal)).toBe(true);
  expect(fake).toHaveBeenCalledTimes(2);
});

test("tool permissions cannot override global disable or silently grant Business access", () => {
  policy = { ...DEFAULT_POLICY, tools: { web_search: true, read_page: false, deepl: false } };
  commit([connection(), incoming("denied")]);
  runCommand("/settings");
  click("👥 Business-диалоги");
  click("⛔ Guest");
  click("Инструменты");
  click("read_page: недоступен");
  expect(menu?.keyboard.inline_keyboard.flat().some((button) => button.text === "read_page: недоступен")).toBe(true);
  click("web_search: выкл");
  click("web_search: вкл");
  const conversation = storage.getConversation(business);
  if (!conversation) {
    throw new Error("missing business");
  }
  expect(storage.getSettings(conversation.id)?.tool_policy.web_search).toBe(false);
  commit([incoming("still denied")]);
  expect(storage.history(conversation.id)).toEqual([]);
  runCommand("/settings");
  click("👥 Business-диалоги");
  click("Все доступные");
  commit([incoming("allowed by policy")]);
  expect(storage.history(conversation.id)).toHaveLength(1);
  click("Только разрешённые");
  commit([incoming("denied by policy again")]);
  expect(storage.history(conversation.id)).toHaveLength(1);
});
test("clear Business preserves sent status, scrubs completed output and leaves Ordinary intact", () => {
  commit([connection(), incoming("initial denied")]);
  runCommand("/settings");
  click("👥 Business-диалоги");
  click("⛔ Guest");
  click("Разрешить");
  commit([incoming("business content"), messageUpdate("ordinary content")]);
  const conversation = storage.getConversation(business);
  if (!conversation) {
    throw new Error("missing business");
  }
  const history = storage.history(conversation.id);
  const job = storage.getJob(history[0]?.turn_id ?? "");
  if (!job) {
    throw new Error("missing business job");
  }
  storage.addOutbox({
    id: "sent",
    job_id: job.id,
    part: 0,
    destination: business,
    content: "old AI",
    state: "sent",
    attempts: 1,
    telegram_message_id: "123",
    sent_at: time,
    generation: job.generation,
  });
  click("Очистить память");
  click("Подтвердить очистку");
  expect(storage.getOutbox(job.id)[0]).toMatchObject({ state: "sent", content: "", telegram_message_id: "123" });
  expect(storage.history(conversation.id)).toEqual([]);
  expect(storage.getSettings(conversation.id)?.allow_auto).toBe(true);
  expect(storage.history(chat().id)[0]?.content).toBe("ordinary content");
});
test("cleared inline query cannot be recreated by replay with another update identifier", () => {
  const inlineQuery = { id: "unique", from: owner, query: "sensitive" };
  commit([{ update_id: ++sequence, inline_query: inlineQuery }]);
  runCommand("/settings");
  click("🧠 Память");
  click("Inline");
  click("Подтвердить очистку");
  const actions = commit([{ update_id: ++sequence, inline_query: inlineQuery }]);
  expect(actions).toEqual([{ kind: "answer", queryId: "unique" }]);
  using database = new Database(databasePath);
  expect(database.prepare("SELECT COUNT(*) AS count FROM inline_queries").get()?.count).toBe(0);
});
test("clear transaction rolls back generation, messages and callback token when SQL fails", () => {
  commit([messageUpdate("retain on failure")]);
  const conversation = chat();
  runCommand("/clear");
  const confirmation = callback(data("Подтвердить очистку"));
  {
    using database = new Database(databasePath);
    database.exec("CREATE TRIGGER fail_clear BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'synthetic'); END;");
  }
  expect(() => commit([confirmation])).toThrow("synthetic");
  expect(storage.getConversation(ordinary)?.generation).toBe(0);
  expect(storage.history(conversation.id)[0]?.content).toBe("retain on failure");
  {
    using database = new Database(databasePath);
    database.exec("DROP TRIGGER fail_clear");
  }
  expect(commit([confirmation])).toMatchObject([
    { kind: "callback", valid: true },
    { kind: "admin_edit", text: expect.stringContaining("очищена") },
  ]);
  expect(storage.history(conversation.id)).toEqual([]);
});
test("uncertain reaction outcome never retries", async () => {
  const inputMessage = messageUpdate("reaction");
  commit([inputMessage]);
  const transport = {
    setMessageReaction: vi.fn(async () => {
      throw new Error("uncertain");
    }),
  };
  const signal = new AbortController().signal;
  const messageId = String(inputMessage.message.message_id);
  const attempt = () => reactToOrdinaryMessage(storage, transport, ALWAYS_REACT, "100", ordinary, messageId, 0, "🔥", signal);

  await expect(attempt()).rejects.toThrow("uncertain");
  expect(await attempt()).toBe(false);
  expect(transport.setMessageReaction).toHaveBeenCalledOnce();
});

test("v3 migration preserves existing conversation, settings and cursor", () => {
  const oldPath = join(temporaryDirectory, "v3.sqlite");
  {
    using database = new Database(oldPath);
    migrate(database, migrations.slice(0, 3));
    const insertConversation = `
      INSERT INTO conversations (id, bot_id, mode, connection_id, scope_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `;
    const insertSettings = `
      INSERT INTO chat_settings (conversation_id, allow_auto, tool_policy, owner_pause, style, retention)
      VALUES (?, ?, ?, ?, ?, ?)
    `;
    const insertCursor = `
      INSERT INTO polling_cursor (bot_id, last_committed_offset, updated_at, epoch)
      VALUES (?, ?, ?, ?)
    `;

    const tools = '{"tavily":false,"wikipedia":false,"deepl":false}';
    database.prepare(insertConversation).run("existing", "42", "ordinary", "", "100", now);
    database.prepare(insertSettings).run("existing", 1, tools, 0, "{}", "{}");
    database.prepare(insertCursor).run("42", "13", now, 0);
  }

  const upgraded = Storage.open(oldPath);
  try {
    expect(upgraded.diagnostics().schemaVersion).toBe(10);
    expect(upgraded.getConversation(ordinary)?.id).toBe("existing");
    expect(upgraded.getSettings("existing")?.allow_auto).toBe(true);
    expect(upgraded.getCursor("42")?.last_committed_offset).toBe("13");
  } finally {
    upgraded.close();
  }
  using database = new Database(oldPath);
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("a failed batch rolls back the preference, menu, registration and cursor together", () => {
  runCommand("/settings");
  click("❤️ Реакции");

  const change = callback(data("25%"));
  const next = messageUpdate("second update");
  const batch = normalizeBatch([change, next], "42", "100", time, "mock_bot");
  const actions: InlineAction[] = [];
  const previous = storage.getCursor("42");

  using database = new Database(databasePath);
  const failAfterPreference = `
    CREATE TRIGGER fail_after_preference BEFORE INSERT ON processed_updates
    WHEN EXISTS (SELECT 1 FROM bot_preferences WHERE reaction_probability = 0.25)
    BEGIN SELECT RAISE(ABORT,'after preference change'); END;
  `;
  database.exec(failAfterPreference);

  const options = { epoch: 0, recover: false, actions, policy };
  expect(() => storage.commitUpdates("42", offset, batch, time, options)).toThrow("after preference change");

  expect(actions).toEqual([]);
  expect(storage.getCursor("42")).toEqual(previous);
  expect(storage.hasUpdate("42", String(change.update_id))).toBe(false);
  expect(storage.getPreferences("42", "100").reactionProbability).toBeNull();

  database.exec("DROP TRIGGER fail_after_preference");
  commit([change, next]);

  expect(storage.getPreferences("42", "100").reactionProbability).toBe(0.25);
});

function reactionAttempt() {
  const incoming = messageUpdate("reaction");
  commit([incoming]);

  const messageId = String(incoming.message.message_id);
  const transport = { setMessageReaction: vi.fn(async () => true) };
  const signal = new AbortController().signal;

  function attempt(reactionProbability: number, reactionsEnabled = true) {
    return reactToOrdinaryMessage(storage, transport, { reactionsEnabled, reactionProbability }, "100", ordinary, messageId, 0, "🔥", signal);
  }

  return { attempt, transport, messageId, incoming };
}

test("0% persists a refusal across restart and a later 100% setting", async () => {
  runCommand("/settings");
  click("❤️ Реакции");
  click("0%");
  const { attempt, transport } = reactionAttempt();

  expect(await attempt(1)).toBe(false);

  restart();
  click("100%");

  expect(storage.getPreferences("42", "100").reactionProbability).toBe(1);
  expect(await attempt(1)).toBe(false);
  expect(transport.setMessageReaction).not.toHaveBeenCalled();

  using database = new Database(databasePath);
  expect(database.prepare("SELECT allowed FROM reaction_decisions").all()).toEqual([{ allowed: 0 }]);
  expect(database.prepare("SELECT job_id FROM reaction_claims").all()).toEqual([]);

  const fresh = reactionAttempt();
  expect(await fresh.attempt(1)).toBe(true);
  expect(await fresh.attempt(1)).toBe(false);
  expect(fresh.transport.setMessageReaction).toHaveBeenCalledOnce();
});

test("current zero probability blocks an earlier positive decision without claiming it", async () => {
  const { attempt, messageId, transport } = reactionAttempt();
  expect(storage.reactionDecision(ordinary, messageId, 0, 1)).toBe(true);

  expect(await attempt(0)).toBe(false);
  expect(transport.setMessageReaction).not.toHaveBeenCalled();

  using database = new Database(databasePath);
  expect(database.prepare("SELECT allowed FROM reaction_decisions").all()).toEqual([{ allowed: 1 }]);
  expect(database.prepare("SELECT job_id FROM reaction_claims").all()).toEqual([]);
});

test.each([NaN, Infinity, -Infinity, -0.01, 1.01])("invalid probability %s creates no decision or claim", async (probability) => {
  const { attempt, messageId, transport } = reactionAttempt();

  expect(await attempt(probability)).toBe(false);
  expect(storage.reactionDecision(ordinary, messageId, 0, probability)).toBe(false);
  expect(transport.setMessageReaction).not.toHaveBeenCalled();

  using database = new Database(databasePath);
  expect(database.prepare("SELECT allowed FROM reaction_decisions").all()).toEqual([]);
  expect(database.prepare("SELECT job_id FROM reaction_claims").all()).toEqual([]);
});

test("global and user switches block a saved approval without reserving a send", async () => {
  const { attempt, messageId, transport } = reactionAttempt();
  expect(storage.reactionDecision(ordinary, messageId, 0, 1)).toBe(true);

  expect(await attempt(1, false)).toBe(false);

  runCommand("/settings");
  click("❤️ Реакции");
  click("Отключить");

  expect(await attempt(1)).toBe(false);
  expect(transport.setMessageReaction).not.toHaveBeenCalled();

  using database = new Database(databasePath);
  expect(database.prepare("SELECT job_id FROM reaction_claims").all()).toEqual([]);
});

test("duplicate delivery reuses one decision and one claim after restart", async () => {
  const { attempt, transport, incoming } = reactionAttempt();

  expect(await attempt(1)).toBe(true);
  restart();

  commit([incoming]);
  commit([{ ...incoming, update_id: ++sequence }]);

  expect(await attempt(1)).toBe(false);
  expect(transport.setMessageReaction).toHaveBeenCalledOnce();

  using database = new Database(databasePath);
  expect(database.prepare("SELECT allowed FROM reaction_decisions").all()).toEqual([{ allowed: 1 }]);
  expect(database.prepare("SELECT job_id FROM reaction_claims").all()).toHaveLength(1);
});

test.each(["cancelled", "sent", "uncertain", "dead"])("a %s job cannot resume or get a new decision", async (status) => {
  const approved = reactionAttempt();
  const undecided = reactionAttempt();
  expect(storage.reactionDecision(ordinary, approved.messageId, 0, 1)).toBe(true);

  using database = new Database(databasePath);
  database.prepare("UPDATE jobs SET status=?").run(status);

  expect(await approved.attempt(1, false)).toBe(false);
  expect(await approved.attempt(1)).toBe(false);
  expect(await undecided.attempt(1)).toBe(false);
  expect(database.prepare("SELECT allowed FROM reaction_decisions").all()).toEqual([{ allowed: 1 }]);
  expect(database.prepare("SELECT job_id FROM reaction_claims").all()).toEqual([]);
});

test("clearing memory invalidates an approval before the public send", async () => {
  const { attempt, messageId, transport } = reactionAttempt();
  expect(storage.reactionDecision(ordinary, messageId, 0, 1)).toBe(true);

  storage.clearHistory(chat().id, time);

  expect(await attempt(1)).toBe(false);
  expect(transport.setMessageReaction).not.toHaveBeenCalled();
});

test("closing settings invalidates the previous keyboard and replaying the command cannot reopen it", () => {
  const command = messageUpdate("/settings");
  commit([command]);
  const previousButton = data("❤️ Реакции");

  click("Закрыть");

  expect(menu?.text).toBe("Меню закрыто.");
  expect(menu?.keyboard.inline_keyboard).toEqual([]);
  expect(commit([callback(previousButton)])).toEqual([{ kind: "callback", callbackId: String(sequence), valid: false }]);
  expect(commit([{ ...command, update_id: ++sequence }])).toEqual([]);
});

test("changing Inline tools keeps the Ordinary tool policy independent", () => {
  policy = { ...DEFAULT_POLICY, tools: { ...DEFAULT_POLICY.tools, web_search: true } };
  runCommand("/settings");

  click("🛠 Инструменты");
  click("Inline");
  click("web_search: выкл");
  click("web_search: вкл");

  const inline = storage.getConversation({ ...ordinary, mode: "inline" });
  if (!inline) {
    throw new Error("Missing Inline conversation");
  }

  expect(storage.getSettings(inline.id)?.tool_policy.web_search).toBe(false);
  expect(storage.getSettings(chat().id)).toBeUndefined();

  runCommand("/settings");
  click("🛠 Инструменты");
  click("Обычный бот");

  expect(data("web_search: вкл")).toBeTruthy();
});

test("Business pagination shows each owned dialogue once and restores the first page", () => {
  commit([connection()]);
  for (let peerId = 201; peerId <= 207; peerId++) {
    const update = incoming("private");
    update.business_message.from = { ...peer, id: peerId, first_name: `Guest ${peerId}` };
    update.business_message.chat.id = peerId;
    commit([update]);
  }

  runCommand("/settings");
  click("👥 Business-диалоги");

  const labels = () =>
    menu?.keyboard.inline_keyboard
      .flat()
      .map((button) => button.text)
      .filter((label) => label.startsWith("⛔")) ?? [];
  const firstPage = labels();
  expect(firstPage).toHaveLength(6);

  click("Следующая");
  expect(labels()).toHaveLength(1);
  expect(new Set([...firstPage, ...labels()]).size).toBe(7);

  click("Предыдущая");
  expect(labels()).toEqual(firstPage);
});

const malformedUpdateTypes = ["business_connection", "deleted_business_messages", "chosen_inline_result", "callback_query"];

test.each(malformedUpdateTypes)("malformed %s updates are recorded without jobs or actions", (type) => {
  const update = { update_id: ++sequence, [type]: {} };
  const batch = normalizeBatch([update], "42", "100", time, "mock_bot");

  expect(batch[0]?.update.disposition).toBe("invalid");
  expect(commit([update])).toEqual([]);
  expect(storage.hasUpdate("42", String(sequence))).toBe(true);
  expect(jobCount()).toBe(0);
});

test("a Business message without a connection cannot enter ordinary memory", () => {
  const update = incoming("private");
  const { business_connection_id, ...message } = update.business_message;
  expect(business_connection_id).toBe("biz");

  const batch = normalizeBatch([{ update_id: sequence, business_message: message }], "42", "100", time);
  expect(batch[0]?.update.disposition).toBe("invalid");
  expect(batch[0]?.incoming).toBeUndefined();
});

test("an invalid command entity length cannot open a menu or reach AI", () => {
  const update = messageUpdate("/settings", { entities: [{ type: "bot_command", offset: 0, length: 3 }] });

  expect(commit([update])).toEqual([]);
  expect(jobCount()).toBe(0);
  expect(storage.getConversation(ordinary)).toBeUndefined();
});
test("AI controls bind to owner and survive restart", () => {
  runCommand("/settings");
  click("🧠 AI");
  commit([callback(data("ordinary LOCAL"), menuId, peer)]);
  expect(storage.ai.read("42").ordinary).toBe("AUTO");
  click("ordinary LOCAL");
  click("business CLOUD");
  click("Лимит 50%");
  restart();
  expect(storage.ai.read("42")).toMatchObject({ ordinary: "LOCAL", business: "CLOUD", inline: "AUTO", percent: 50 });
});
test("owner can change global and local tool access across restart", () => {
  runCommand("/settings");
  click("🛠 Инструменты");
  commit([callback(data("🔎 LOCAL ×"), menuId, peer)]);
  expect(storage.ai.read("42").access).toBeUndefined();
  click("🔎 LOCAL ×");
  click("🌐 Страницы ✓");
  restart();
  expect(storage.ai.read("42").access).toEqual({ "web_search.local": true, read_page: false });
});

test("model options are owner-bound, persist and reflect the selected model", () => {
  storage.ai.status.models = ["vendor/first", "vendor/second"];
  runCommand("/settings");
  click("🧠 AI");
  const action = data("ordinary vendor/second");
  commit([callback(action, menuId, peer)]);
  expect(storage.ai.read("42").models).toEqual({});
  click("ordinary vendor/second");
  expect(menu?.text).toContain("ordinary · AUTO · vendor/second");
  restart();
  expect(storage.ai.read("42").models).toEqual({ ordinary: "vendor/second" });
});

test.each([
  ["🧠 AI", false],
  ["🛠 Инструменты", false],
  ["🧠 AI", true],
] as const)("Gateway refreshes %s, failed media %s", async (label, mediaFails) => {
  const controller = new AbortController();
  storage.ai.status.inspectTools = vi.fn(async () => "SearXNG · доступен");
  storage.ai.status.inspectMedia = vi.fn(async () => {
    if (mediaFails) {
      throw Error("private detail");
    }
    return "Vision · доступен";
  });
  storage.ai.status.refresh = vi.fn(async () => {
    throw new Error("private detail");
  });
  let count = 0;
  let action = "";
  const edited: string[] = [];
  await new TelegramGateway({
    storage,
    ownerId: "100",
    now: () => time,
    transport: {
      getMe: async () => bot,
      getUpdates: async () => {
        if (++count === 1) {
          return [messageUpdate("/settings")];
        }
        if (count === 2) {
          return [callback(action, 700)];
        }
        controller.abort();
        return [];
      },
      sendAdminMessage: async (_id, _text, keyboard) => {
        const button = keyboard.inline_keyboard.flat().find((b) => b.text === label);
        if (!button || !("callback_data" in button)) {
          throw Error("missing button");
        }
        action = button.callback_data;
        return { message_id: 700, chat: { id: 100, type: "private" } };
      },
      editAdminMessage: async (_id, _msg, text) => {
        edited.push(text);
        return true;
      },
    },
  }).run(controller.signal);
  expect(edited).toHaveLength(1);
  expect(edited[0]).toContain(label === "🧠 AI" ? (mediaFails ? "Проверка Vision и STT не удалась" : "Vision · доступен") : "SearXNG · доступен");
  if (label === "🧠 AI") {
    expect(edited[0]).toContain("Баланс OpenRouter, USD — недоступен");
  }
  expect(edited[0]).not.toContain("private detail");
});
