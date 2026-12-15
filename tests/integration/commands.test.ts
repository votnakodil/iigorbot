import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type ConversationIdentity, Storage } from "../../src/storage/index.ts";
import { migrate, migrations } from "../../src/storage/migrations.ts";
import { createTelegramTransport } from "../../src/telegram/api.ts";
import {
  type AdminResponse,
  defaultPolicy,
  probabilityAllows,
} from "../../src/telegram/commands.ts";
import type { InlineAction } from "../../src/telegram/events.ts";
import { TelegramGateway } from "../../src/telegram/index.ts";
import { normalizeBatch } from "../../src/telegram/normalize.ts";
import { reactToOrdinaryMessage } from "../../src/telegram/reactions.ts";

const owner = { id: 100, is_bot: false, first_name: "Owner" };
const bot = { id: 42, is_bot: true, first_name: "Mock", username: "mock_bot" };
const peer = { id: 200, is_bot: false, first_name: "Guest" };
const now = 1700000000000;
const ordinary: ConversationIdentity = {
  bot_id: "42",
  mode: "ordinary",
  connection_id: "",
  scope_id: "100",
};
const business: ConversationIdentity = {
  bot_id: "42",
  mode: "business",
  connection_id: "biz",
  scope_id: "200",
};
let folder: string;
let path: string;
let storage: Storage;
let seq: number;
let offset: string | undefined;
let time: number;
let policy = defaultPolicy;
let menu: AdminResponse | undefined;
let menuId: number;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "iigorbot-commands-"));
  path = join(folder, "test.sqlite");
  storage = Storage.open(path);
  seq = 0;
  offset = undefined;
  time = now;
  menu = undefined;
  menuId = 1000;
  policy = defaultPolicy;
});
afterEach(() => {
  storage.close();
  rmSync(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
});
function commit(updates: unknown[]) {
  const actions: InlineAction[] = [];
  offset = storage.commitUpdates(
    "42",
    offset,
    normalizeBatch(updates, "42", "100", time, "mock_bot"),
    time,
    { epoch: 0, recover: false, actions, policy },
  ).last_committed_offset;
  for (const a of actions) {
    if (a.kind === "admin_send" || a.kind === "admin_edit") {
      menu = a;
      if (a.kind === "admin_send") {
        menuId++;
        if (a.token)
          storage.bindAdminMenu("42", "100", a.token, String(menuId));
      }
    }
  }
  return actions;
}
function msg(
  text?: string,
  extra: Record<string, unknown> = {},
  from = owner,
  chatType = "private",
) {
  const id = ++seq;
  return {
    update_id: id,
    message: {
      message_id: id,
      chat: { id: from.id, type: chatType },
      from,
      ...(text === undefined ? {} : { text }),
      ...extra,
    },
  };
}
function cmd(text: string) {
  return commit([
    msg(text, {
      entities: [
        { type: "bot_command", offset: 0, length: text.split(" ")[0]?.length },
      ],
    }),
  ]);
}
function callback(
  data: string,
  id = menuId,
  from = owner,
  chatId = 100,
  sender = bot,
  extra = {},
) {
  return {
    update_id: ++seq,
    callback_query: {
      id: String(seq),
      from,
      data,
      message: {
        message_id: id,
        chat: { id: chatId, type: "private" },
        from: sender,
        ...extra,
      },
    },
  };
}
function data(label: string) {
  const button = menu?.keyboard.inline_keyboard
    .flat()
    .find((b) => "callback_data" in b && b.text === label);
  if (!button || !("callback_data" in button))
    throw new Error(`missing ${label}`);
  return button.callback_data;
}
function click(label: string) {
  return commit([callback(data(label))]);
}
function connection(enabled = true, can_reply = true) {
  return {
    update_id: ++seq,
    business_connection: {
      id: "biz",
      user: owner,
      is_enabled: enabled,
      rights: { can_reply },
    },
  };
}
function incoming(text: string, id = ++seq) {
  return {
    update_id: seq,
    business_message: {
      message_id: id,
      chat: { id: 200, type: "private" },
      from: peer,
      business_connection_id: "biz",
      date: Math.floor(time / 1000),
      text,
    },
  };
}
function chat() {
  const c = storage.getConversation(ordinary);
  if (!c) throw new Error("missing ordinary");
  return c;
}
function jobCount() {
  using db = new Database(path);
  return db.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.n;
}

test("start and settings respond once, owner commands with username, other bot and unknown commands", () => {
  const update = msg("/start@mock_bot", {
    entities: [{ type: "bot_command", offset: 0, length: 15 }],
  });
  expect(commit([update])[0]).toMatchObject({
    kind: "admin_send",
    text: expect.stringContaining("Привет"),
  });
  expect(commit([update])).toEqual([]);
  expect(storage.history(chat().id)).toEqual([]);
  expect(jobCount()).toBe(0);
  expect(cmd("/settings@another_bot")).toEqual([]);
  expect(cmd("/unknown")[0]).toMatchObject({
    text: expect.stringContaining("Неизвестная"),
  });
  expect(cmd("/settings")[0]).toMatchObject({
    text: expect.stringContaining("70%"),
  });
  expect(
    commit([msg("/clear", {}, peer), msg("/settings", {}, owner, "group")]),
  ).toEqual([]);
  expect(jobCount()).toBe(0);
});
test("menu callbacks bind exact message, owner, bot, expiry, one-time token, and UTF-8 size", () => {
  cmd("/settings");
  const token = data("❤️ Реакции");
  for (const u of [
    callback(token, menuId + 1),
    callback(token, menuId, peer),
    callback(token, menuId, owner, 200),
    callback(token, menuId, owner, 100, { ...bot, id: 43 }),
    callback(token, menuId, owner, 100, bot, { business_connection_id: "biz" }),
    callback("ig:fake:0"),
  ]) {
    expect(commit([u])).toEqual([
      { kind: "callback", callbackId: u.callback_query.id, valid: false },
    ]);
  }
  const valid = callback(token);
  expect(commit([valid])).toMatchObject([
    { kind: "callback", valid: true },
    { kind: "admin_edit", text: expect.stringContaining("70%") },
  ]);
  expect(commit([valid])).toEqual([]);
  expect(commit([callback(token)])).toMatchObject([
    { kind: "callback", valid: false },
  ]);
  const stale = data("25%");
  time += 16 * 60000;
  expect(commit([callback(stale)])).toMatchObject([
    { kind: "callback", valid: false },
  ]);
  expect(storage.getPreferences("42", "100").reactionProbability).toBeNull();
  expect(Buffer.byteLength(token)).toBeLessThanOrEqual(64);
});
test("preferences persist, global reaction disable wins and defaults restore", async () => {
  cmd("/settings");
  click("❤️ Реакции");
  click("25%");
  expect(menu?.text).toContain("25%");
  click("Отключить");
  expect(storage.getPreferences("42", "100")).toMatchObject({
    reactionsEnabled: false,
    reactionProbability: 0.25,
  });
  storage.close();
  storage = Storage.open(path);
  const newMessage = msg("Hello");
  commit([newMessage]);
  const transport = { setMessageReaction: vi.fn(async () => true) };
  expect(
    await reactToOrdinaryMessage(
      storage,
      transport,
      { reactionsEnabled: true, reactionProbability: 1 },
      "100",
      ordinary,
      String(newMessage.message.message_id),
      0,
      "🔥",
      new AbortController().signal,
    ),
  ).toBe(false);
  expect(transport.setMessageReaction).not.toHaveBeenCalled();
  click("По умолчанию");
  expect(storage.getPreferences("42", "100")).toMatchObject({
    reactionsEnabled: null,
    reactionProbability: null,
  });
  policy = { ...defaultPolicy, reactionsEnabled: false };
  cmd("/settings");
  click("❤️ Реакции");
  click("Включить");
  expect(menu?.text).toContain("Глобально отключены");
});
test("business discovery does not retain denied text, menu grants and forbids prospectively", () => {
  commit([connection(), incoming("private denied")]);
  const c = storage.getConversation(business);
  if (!c) throw new Error("missing business");
  expect(storage.history(c.id)).toEqual([]);
  expect(jobCount()).toBe(0);
  cmd("/settings");
  click("👥 Business-диалоги");
  expect(menu?.text).toContain("только разрешённые");
  click("⛔ Guest");
  click("Разрешить");
  commit([incoming("new allowed")]);
  expect(storage.history(c.id).map((m) => m.content)).toEqual(["new allowed"]);
  const job = storage.getJob(storage.history(c.id)[0]?.turn_id ?? "");
  expect(job?.status).toBe("queued");
  click("Запретить");
  expect(storage.getJob(job?.id ?? "")?.status).toBe("cancelled");
  commit([incoming("later denied")]);
  expect(storage.history(c.id)).toHaveLength(1);
  storage.close();
  storage = Storage.open(path);
  expect(storage.getSettings(c.id)?.allow_auto).toBe(false);
});
test("business all policy must be explicit and individual denial wins", () => {
  commit([connection(), incoming("not stored")]);
  cmd("/settings");
  click("👥 Business-диалоги");
  click("Все доступные");
  expect(storage.getPreferences("42", "100").businessAll).toBe(true);
  commit([incoming("all allowed")]);
  const c = storage.getConversation(business);
  if (!c) throw new Error("missing");
  expect(storage.history(c.id)).toHaveLength(1);
  click("✅ Guest");
  click("Запретить");
  commit([incoming("explicit denied")]);
  expect(storage.history(c.id)).toHaveLength(1);
});
test("transcription waits, survives restart, claims one media job, cancel and expiry", () => {
  cmd("/transcribe");
  storage.close();
  storage = Storage.open(path);
  const audio = msg(undefined, {
    voice: { file_id: "synthetic-voice", duration: 12 },
  });
  expect(commit([audio])[0]).toMatchObject({
    text: expect.stringContaining("STT ещё не подключён"),
  });
  expect(commit([audio])).toEqual([]);
  const c = chat();
  expect(
    storage.getJob(
      JSON.stringify([c.id, String(audio.message.message_id), "transcribe"]),
    )?.payload,
  ).toEqual({
    file_id: "synthetic-voice",
    kind: "voice",
    messageId: String(audio.message.message_id),
    duration: 12,
  });
  cmd("/transcribe");
  cmd("/cancel");
  commit([msg(undefined, { audio: { file_id: "cancelled" } })]);
  cmd("/transcribe");
  time += 16 * 60000;
  commit([msg(undefined, { audio: { file_id: "expired" } })]);
  expect(jobCount()).toBe(1);
});
test("reply transcription accepts owner media, rejects reply from other users", () => {
  const media = {
    message_id: 555,
    chat: { id: 100, type: "private" },
    from: owner,
    audio: { file_id: "synthetic-file", file_size: 100, duration: 9 },
  };
  commit([msg("/transcribe", { reply_to_message: media })]);
  expect(
    storage.getJob(JSON.stringify([chat().id, "555", "transcribe"]))?.payload,
  ).toMatchObject({ file_id: "synthetic-file", file_size: 100 });
  commit([
    msg("/transcribe", {
      reply_to_message: { ...media, from: peer, message_id: 556 },
    }),
  ]);
  expect(jobCount()).toBe(1);
});
test("clear requires one-time confirmation, scrubs payload/outbox and preserves settings/technical ids", () => {
  const m = msg("user content");
  commit([m]);
  const c = chat();
  const job = storage.getJob(
    JSON.stringify([c.id, String(m.message.message_id)]),
  );
  if (!job) throw new Error("missing job");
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
  cmd("/clear");
  const confirm = data("Подтвердить очистку");
  expect(storage.history(c.id)).toHaveLength(1);
  const pressed = callback(confirm);
  commit([pressed]);
  expect(storage.history(c.id)).toEqual([]);
  expect(storage.getJob(job.id)).toMatchObject({
    payload: {},
    status: "cancelled",
  });
  expect(storage.getOutbox(job.id)[0]).toMatchObject({
    content: "",
    state: "cancelled",
  });
  expect(storage.getConversation(ordinary)?.generation).toBe(1);
  expect(commit([pressed])).toEqual([]);
  expect(commit([callback(confirm)])).toMatchObject([
    { kind: "callback", valid: false },
  ]);
  commit([m]);
  expect(storage.history(c.id)).toEqual([]);
  expect(storage.hasUpdate("42", String(m.update_id))).toBe(true);
});
test("clear all removes inline correlation even without an Inline conversation; other bot unaffected", () => {
  const other = storage.createConversation({ ...ordinary, bot_id: "43" }, time);
  storage.addMessage({
    conversation_id: other.id,
    role: "user",
    source_update_id: "1",
    source_message_id: "1",
    content: "other",
    created_at: time,
    turn_id: "t",
  });
  const id = ++seq;
  commit([
    {
      update_id: id,
      inline_query: { id: "q", from: owner, query: "secret query" },
    },
  ]);
  cmd("/settings");
  click("🧠 Память");
  click("Вся память");
  click("Подтвердить очистку");
  using db = new Database(path);
  expect(
    db
      .prepare("SELECT COUNT(*) AS n FROM inline_queries WHERE bot_id='42'")
      .get()?.n,
  ).toBe(0);
  expect(storage.history(other.id)[0]?.content).toBe("other");
  expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe(
    "ok",
  );
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});
test("probability sample is fixed and stable at 70%, with endpoints and invalid values", () => {
  const ids = Array.from({ length: 10000 }, (_, i) => [
    "42",
    "ordinary",
    "",
    "fixed-conversation",
    String(i),
    "0",
  ]);
  const count = ids.filter((id) => probabilityAllows(id, 0.7)).length;
  expect(count).toBeGreaterThan(6800);
  expect(count).toBeLessThan(7200);
  expect(ids.every((id) => probabilityAllows(id, 1))).toBe(true);
  expect(ids.every((id) => !probabilityAllows(id, 0))).toBe(true);
  expect(probabilityAllows(ids[0] ?? [], NaN)).toBe(false);
  expect(probabilityAllows(ids[0] ?? [], 1.1)).toBe(false);
});
test("decision persisted across restart and generation invalidation", () => {
  const m = msg("hello");
  commit([m]);
  const id = String(m.message.message_id);
  const result = storage.reactionDecision(ordinary, id, 0, 0.7);
  storage.close();
  storage = Storage.open(path);
  expect(storage.reactionDecision(ordinary, id, 0, result ? 0.01 : 1)).toBe(
    result,
  );
  storage.clearHistory(chat().id, time);
  expect(storage.reactionDecision(ordinary, id, 0, 1)).toBe(false);
});
test("gateway sends menu after commit, binds the actual returned message and edits on callback", async () => {
  const controller = new AbortController();
  let calls = 0;
  let actionData = "";
  const send = vi.fn(
    async (_id: string, _text: string, keyboard: AdminResponse["keyboard"]) => {
      expect(storage.getCursor("42")?.last_committed_offset).toBe("2");
      const button = keyboard.inline_keyboard
        .flat()
        .find((b) => b.text === "❤️ Реакции");
      if (!button || !("callback_data" in button))
        throw new Error("missing callback");
      actionData = button.callback_data;
      return { message_id: 700, chat: { id: 100, type: "private" } };
    },
  );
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
        if (calls === 1) return [msg("/settings")];
        if (calls === 2) return [callback(actionData, 700)];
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
  const fake = vi.fn(async () =>
    Response.json({
      ok: true,
      result: { message_id: 1, chat: { id: 100, type: "private" } },
    }),
  );
  const t = createTelegramTransport("42:synthetic", fake);
  const signal = new AbortController().signal;
  await t.sendAdminMessage("100", "text", { inline_keyboard: [] }, signal);
  fake.mockResolvedValueOnce(
    Response.json({
      ok: false,
      error_code: 400,
      description: "Bad Request: message is not modified",
    }),
  );
  expect(
    await t.editAdminMessage("100", 1, "text", { inline_keyboard: [] }, signal),
  ).toBe(true);
  expect(fake).toHaveBeenCalledTimes(2);
});

test("tool permissions cannot override global disable or silently grant Business access", () => {
  policy = {
    ...defaultPolicy,
    tools: { tavily: true, wikipedia: false, deepl: false },
  };
  commit([connection(), incoming("denied")]);
  cmd("/settings");
  click("👥 Business-диалоги");
  click("⛔ Guest");
  click("Инструменты");
  click("wikipedia: недоступен");
  expect(
    menu?.keyboard.inline_keyboard
      .flat()
      .some((button) => button.text === "wikipedia: недоступен"),
  ).toBe(true);
  click("tavily: вкл");
  const c = storage.getConversation(business);
  if (!c) throw new Error("missing business");
  expect(storage.getSettings(c.id)?.tool_policy.tavily).toBe(false);
  commit([incoming("still denied")]);
  expect(storage.history(c.id)).toEqual([]);
  cmd("/settings");
  click("👥 Business-диалоги");
  click("Все доступные");
  commit([incoming("allowed by policy")]);
  expect(storage.history(c.id)).toHaveLength(1);
  click("Только разрешённые");
  commit([incoming("denied by policy again")]);
  expect(storage.history(c.id)).toHaveLength(1);
});
test("clear Business preserves sent status, scrubs completed output and leaves Ordinary intact", () => {
  commit([connection(), incoming("initial denied")]);
  cmd("/settings");
  click("👥 Business-диалоги");
  click("⛔ Guest");
  click("Разрешить");
  commit([incoming("business content"), msg("ordinary content")]);
  const c = storage.getConversation(business);
  if (!c) throw new Error("missing business");
  const j = storage.getJob(storage.history(c.id)[0]?.turn_id ?? "");
  if (!j) throw new Error("missing business job");
  storage.addOutbox({
    id: "sent",
    job_id: j.id,
    part: 0,
    destination: business,
    content: "old AI",
    state: "sent",
    attempts: 1,
    telegram_message_id: "123",
    sent_at: time,
    generation: j.generation,
  });
  click("Очистить память");
  click("Подтвердить очистку");
  expect(storage.getOutbox(j.id)[0]).toMatchObject({
    state: "sent",
    content: "",
    telegram_message_id: "123",
  });
  expect(storage.history(c.id)).toEqual([]);
  expect(storage.getSettings(c.id)?.allow_auto).toBe(true);
  expect(storage.history(chat().id)[0]?.content).toBe("ordinary content");
});
test("cleared inline query cannot be recreated by replay with another update identifier", () => {
  const q = { id: "unique", from: owner, query: "sensitive" };
  commit([{ update_id: ++seq, inline_query: q }]);
  cmd("/settings");
  click("🧠 Память");
  click("Inline");
  click("Подтвердить очистку");
  const actions = commit([{ update_id: ++seq, inline_query: q }]);
  expect(actions).toEqual([{ kind: "answer", queryId: "unique" }]);
  using db = new Database(path);
  expect(db.prepare("SELECT COUNT(*) AS n FROM inline_queries").get()?.n).toBe(
    0,
  );
});
test("clear transaction rolls back generation, messages and callback token when SQL fails", () => {
  commit([msg("retain on failure")]);
  const c = chat();
  cmd("/clear");
  const confirmation = callback(data("Подтвердить очистку"));
  {
    using db = new Database(path);
    db.exec(
      "CREATE TRIGGER fail_clear BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'synthetic'); END;",
    );
  }
  expect(() => commit([confirmation])).toThrow();
  expect(storage.getConversation(ordinary)?.generation).toBe(0);
  expect(storage.history(c.id)[0]?.content).toBe("retain on failure");
  {
    using db = new Database(path);
    db.exec("DROP TRIGGER fail_clear");
  }
  expect(commit([confirmation])).toMatchObject([
    { kind: "callback", valid: true },
    { kind: "admin_edit", text: expect.stringContaining("очищена") },
  ]);
  expect(storage.history(c.id)).toEqual([]);
});
test("uncertain reaction outcome never retries", async () => {
  const m = msg("reaction");
  commit([m]);
  const transport = {
    setMessageReaction: vi.fn(async () => {
      throw new Error("uncertain");
    }),
  };
  const signal = new AbortController().signal;
  const attempt = () =>
    reactToOrdinaryMessage(
      storage,
      transport,
      { reactionsEnabled: true, reactionProbability: 1 },
      "100",
      ordinary,
      String(m.message.message_id),
      0,
      "🔥",
      signal,
    );
  await expect(attempt()).rejects.toThrow("uncertain");
  expect(await attempt()).toBe(false);
  expect(transport.setMessageReaction).toHaveBeenCalledOnce();
});

test("v3 migration preserves existing conversation, settings and cursor", () => {
  const oldPath = join(folder, "v3.sqlite");
  {
    using db = new Database(oldPath);
    migrate(db, migrations.slice(0, 3));
    db.prepare(
      "INSERT INTO conversations(id,bot_id,mode,connection_id,scope_id,updated_at) VALUES(?,?,?,?,?,?)",
    ).run("existing", "42", "ordinary", "", "100", now);
    db.prepare("INSERT INTO chat_settings VALUES(?,?,?,?,?,?)").run(
      "existing",
      1,
      '{"tavily":false,"wikipedia":false,"deepl":false}',
      0,
      "{}",
      "{}",
    );
    db.prepare(
      "INSERT INTO polling_cursor(bot_id,last_committed_offset,updated_at,epoch) VALUES(?,?,?,?)",
    ).run("42", "13", now, 0);
  }
  const upgraded = Storage.open(oldPath);
  try {
    expect(upgraded.diagnostics().schemaVersion).toBe(4);
    expect(upgraded.getConversation(ordinary)?.id).toBe("existing");
    expect(upgraded.getSettings("existing")?.allow_auto).toBe(true);
    expect(upgraded.getCursor("42")?.last_committed_offset).toBe("13");
  } finally {
    upgraded.close();
  }
  using db = new Database(oldPath);
  expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe(
    "ok",
  );
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});
