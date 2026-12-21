import { Database } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z as zod } from "zod";
import { type ConversationIdentity, type Job, type MessageInput, type Outbox, type Settings, Storage, type UpdateInput } from "../../src/storage/index.ts";
import { atomic, migrate, migrations } from "../../src/storage/migrations.ts";

const identity: ConversationIdentity = { bot_id: "90071992547409999", mode: "ordinary", connection_id: "", scope_id: "90071992547409997" };
const at = 1_700_000_000_000;

let storage: Storage;
let conversation: string;

function message(overrides: Partial<MessageInput> = {}): MessageInput {
  return { conversation_id: conversation, role: "user", source_update_id: null, source_message_id: null, content: "synthetic", created_at: at, turn_id: "turn-1", ...overrides };
}

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    conversation_id: conversation,
    generation: 0,
    type: "synthetic",
    payload: { text: "example" },
    status: "queued",
    attempt: 0,
    not_before: at,
    lease_until: null,
    idempotency_key: "key-1",
    error_code: null,
    created_at: at,
    updated_at: at,
    ...overrides,
  };
}

function part(overrides: Partial<Outbox> = {}): Outbox {
  return { id: "part-1", job_id: "job-1", part: 0, destination: identity, content: "synthetic", state: "pending", attempts: 0, telegram_message_id: null, sent_at: null, generation: 0, ...overrides };
}

function update(overrides: Partial<UpdateInput> = {}): UpdateInput {
  return { bot_id: identity.bot_id, update_id: "90071992547410001", received_at: at, type: "message", disposition: "accepted", ...overrides };
}

beforeEach(() => {
  storage = Storage.open(":memory:", 2);
  conversation = storage.createConversation(identity, at).id;
});
afterEach(() => storage.close());

describe("conversation memory", () => {
  test("isolates modes, connections, scopes and bots while preserving IDs", () => {
    const variants: ConversationIdentity[] = [
      identity,
      { ...identity, mode: "inline" },
      { ...identity, mode: "business", connection_id: "connection-a" },
      { ...identity, mode: "business", connection_id: "connection-b" },
      { ...identity, scope_id: "90071992547409998" },
      { ...identity, bot_id: "90071992547410000" },
    ];
    const ids = variants.map((variant) => storage.createConversation(variant, at).id);
    expect(new Set(ids).size).toBe(variants.length);
    for (const variant of variants) {
      const row = storage.getConversation(variant);
      expect(row).toMatchObject(variant);
      expect(row?.id).toBe(storage.createConversation(variant, at + 1).id);
    }
    expect(storage.getConversation({ ...identity, scope_id: "missing" })).toBeUndefined();
    expect(() => storage.createConversation({ ...identity, mode: "business" })).toThrow(zod.ZodError);
    expect(() => storage.createConversation({ ...identity, connection_id: "unexpected" })).toThrow(zod.ZodError);
  });

  test("orders same timestamps by insertion and returns complete latest turns", () => {
    storage.addMessage(message({ content: "1" }));
    storage.addMessage(message({ content: "2", turn_id: "turn-2" }));
    storage.addMessage(message({ content: "3", turn_id: "turn-2" }));
    storage.addMessage(message({ content: "4", turn_id: "turn-3" }));
    storage.addMessage(message({ content: "5", turn_id: "turn-3", role: "assistant" }));
    expect(storage.history(conversation).map((message) => message.content)).toEqual(["1", "2", "3", "4", "5"]);
    expect(storage.recentInteractions(conversation).map((message) => message.content)).toEqual(["2", "3", "4", "5"]);
    expect(storage.recentInteractions(conversation, 1).map((message) => message.content)).toEqual(["4", "5"]);
    expect(() => storage.recentInteractions(conversation, 0)).toThrow("Invalid interaction limit");
  });

  test("deduplicates only source messages in the same conversation", () => {
    const other = storage.createConversation({ ...identity, scope_id: "other" }).id;
    const externalId = "90071992547409999";
    storage.addMessage(message({ source_message_id: externalId, source_update_id: "123" }));

    const duplicate = message({ source_message_id: externalId });
    expect(() => storage.addMessage(duplicate)).toThrow("UNIQUE constraint failed: messages.conversation_id, messages.source_message_id");
    expect(storage.addMessage(message({ conversation_id: other, source_message_id: externalId })).source_message_id).toBe(externalId);
    expect(() => storage.addMessage(message({ conversation_id: "missing" }))).toThrow("FOREIGN KEY constraint failed");
  });

  test("sets state and clears only target history, increments generation and cancels pending work", () => {
    const other = storage.createConversation({ ...identity, scope_id: "other" }).id;
    storage.addMessage(message());
    storage.addMessage(message({ conversation_id: other }));
    storage.saveJobWithOutbox(job(), [part()]);
    storage.saveJobWithOutbox(job({ id: "job-2", idempotency_key: "key-2", status: "uncertain" }), [part({ id: "part-2", job_id: "job-2", state: "uncertain" })]);
    storage.addJob(job({ id: "other-job", conversation_id: other }));
    expect(storage.setConversationState(conversation, "active", at + 100, at)).toMatchObject({ state: "active", manual_until: at + 100 });
    expect(storage.clearHistory(conversation, at + 1).generation).toBe(1);
    expect(storage.history(conversation)).toEqual([]);
    expect(storage.history(other)).toHaveLength(1);
    expect(storage.getJob("job-1")?.status).toBe("cancelled");
    expect(storage.getOutbox("job-1")[0]?.state).toBe("cancelled");
    expect(storage.getJob("job-2")?.status).toBe("uncertain");
    expect(storage.getOutbox("job-2")[0]?.state).toBe("uncertain");
    expect(storage.getJob("other-job")?.status).toBe("queued");
    expect(storage.incrementGeneration(conversation, at + 2).generation).toBe(2);
    expect(() => storage.addJob(job({ id: "stale", idempotency_key: "stale" }))).toThrow("Stale");
  });

  test("keeps stored settings per dialog with independent tool policies", () => {
    const settings: Settings = {
      conversation_id: conversation,
      allow_auto: true,
      tool_policy: { web_search: true, read_page: false, deepl: true },
      owner_pause: false,
      style: { mode: "synthetic" },
      retention: null,
    };
    expect(storage.getSettings(conversation)).toBeUndefined();
    storage.saveSettings(settings);
    expect(storage.getSettings(conversation)).toEqual(settings);
    storage.saveSettings({ ...settings, allow_auto: false, owner_pause: true });
    expect(storage.getSettings(conversation)).toMatchObject({ allow_auto: false, owner_pause: true });
    expect(storage.getSettings("other")).toBeUndefined();
    expect(() => storage.saveSettings({ ...settings, conversation_id: "other" })).toThrow("FOREIGN KEY constraint failed");
  });

  test("stores SQL metacharacters literally", () => {
    const payload = "'; DROP TABLE conversations; --";
    const row = storage.addMessage(message({ content: payload }));
    expect(row.content).toBe(payload);
    expect(storage.history(conversation)).toHaveLength(1);
    expect(storage.createConversation({ ...identity, scope_id: payload }).scope_id).toBe(payload);
  });
});

describe("jobs, outbox and updates", () => {
  test("deduplicates per bot and validates cursor prefix", () => {
    const processedUpdate = update();
    const { bot_id: botId, update_id: updateId } = processedUpdate;

    expect(storage.registerUpdate(processedUpdate)).toBe(true);
    expect(storage.registerUpdate(processedUpdate)).toBe(false);
    expect(storage.registerUpdate({ ...processedUpdate, bot_id: "different" })).toBe(true);
    expect(storage.hasUpdate(botId, updateId)).toBe(true);
    expect(storage.getCursor(botId)).toBeUndefined();
    expect(() => storage.saveCursor(botId, undefined, ["1", updateId], at)).toThrow("Invalid or unprocessed polling prefix");

    const cursor = storage.saveCursor(botId, undefined, [updateId], at);

    expect(cursor.last_committed_offset).toBe("90071992547410002");
    expect(storage.getCursor(botId)).toEqual(cursor);
    expect(() => storage.saveCursor(botId, undefined, [], at)).toThrow("Stale");
    expect(() => storage.saveCursor(botId, cursor.last_committed_offset, [updateId], at)).toThrow("Invalid or unprocessed polling prefix");
    expect(storage.getCursor("different")).toBeUndefined();
  });

  test("commits ordered updates, jobs and cursor together and does not reinsert a recorded update", () => {
    const processedUpdate = update();
    const cursor = storage.commitUpdates(processedUpdate.bot_id, undefined, [{ update: processedUpdate, jobs: [job()] }], at);
    expect(storage.hasUpdate(processedUpdate.bot_id, processedUpdate.update_id)).toBe(true);
    expect(storage.getJob("job-1")).toEqual(job());
    expect(cursor.last_committed_offset).toBe("90071992547410002");
    const next = update({ update_id: "90071992547410004" });
    storage.registerUpdate(next);
    storage.commitUpdates(processedUpdate.bot_id, cursor.last_committed_offset, [{ update: next, jobs: [job()] }], at + 1);
    expect(storage.getCursor(processedUpdate.bot_id)?.last_committed_offset).toBe("90071992547410005");
  });

  test("rolls back all writes on duplicate job or unordered prefix", () => {
    const processedUpdate = update();
    const next = update({ update_id: "90071992547410002" });
    expect(() =>
      storage.commitUpdates(
        processedUpdate.bot_id,
        undefined,
        [
          { update: processedUpdate, jobs: [job()] },
          { update: next, jobs: [job({ id: "job-2" })] },
        ],
        at,
      ),
    ).toThrow("UNIQUE constraint failed: jobs.conversation_id, jobs.idempotency_key");
    expect(storage.hasUpdate(processedUpdate.bot_id, processedUpdate.update_id)).toBe(false);
    expect(storage.hasUpdate(processedUpdate.bot_id, next.update_id)).toBe(false);
    expect(storage.getJob("job-1")).toBeUndefined();
    expect(storage.getCursor(processedUpdate.bot_id)).toBeUndefined();
    expect(() =>
      storage.commitUpdates(
        processedUpdate.bot_id,
        undefined,
        [
          { update: next, jobs: [] },
          { update: processedUpdate, jobs: [] },
        ],
        at,
      ),
    ).toThrow("Unordered polling prefix");
    expect(storage.hasUpdate(processedUpdate.bot_id, next.update_id)).toBe(false);
  });

  test("rejects cross-bot jobs and updates", () => {
    const other = storage.createConversation({ ...identity, bot_id: "123" }).id;
    const processedUpdate = update();
    const foreignJob = job({ conversation_id: other });
    const batch = [{ update: processedUpdate, jobs: [foreignJob] }];

    expect(() => storage.commitUpdates(processedUpdate.bot_id, undefined, batch, at)).toThrow("Mismatched job bot");
    expect(() => storage.commitUpdates("other", undefined, [{ update: processedUpdate, jobs: [] }], at)).toThrow("Mismatched update bot");
    expect(storage.hasUpdate(processedUpdate.bot_id, processedUpdate.update_id)).toBe(false);
  });

  test("keeps idempotency scoped to a conversation", () => {
    const other = storage.createConversation({ ...identity, scope_id: "other" }).id;
    storage.addJob(job());
    expect(() => storage.addJob(job({ id: "duplicate" }))).toThrow("UNIQUE constraint failed: jobs.conversation_id, jobs.idempotency_key");
    storage.addJob(job({ id: "other", conversation_id: other }));
    expect(storage.getJob("other")?.conversation_id).toBe(other);
  });

  test("saves job and ordered outbox, rejects duplicate parts and invalid destination", () => {
    expect(() => storage.saveJobWithOutbox(job(), [part(), part({ id: "duplicate" })])).toThrow("UNIQUE constraint failed: outbox.job_id, outbox.part");
    expect(storage.getJob("job-1")).toBeUndefined();
    expect(storage.getOutbox("job-1")).toHaveLength(0);
    expect(() => storage.saveJobWithOutbox(job(), [part({ job_id: "other" })])).toThrow("Mismatched outbox job");
    expect(() => storage.saveJobWithOutbox(job(), [part({ destination: { ...identity, scope_id: "other" } })])).toThrow("destination");
    expect(() => storage.saveJobWithOutbox(job(), [part({ generation: 1 })])).toThrow("generation");
    const second = part({ id: "part-2", part: 1 });
    storage.saveJobWithOutbox(job(), [second, part()]);
    expect(storage.getOutbox("job-1")).toEqual([part(), second]);
    expect(() => storage.addOutbox(part({ id: "part-3", state: "sent", part: 3 }))).toThrow("CHECK constraint failed: state<>'sent' OR sent_at IS NOT NULL");
  });
});

describe("migration and transaction mechanism", () => {
  test("rolls back schema and version on invalid migration", () => {
    using database = new Database(":memory:");
    expect(() => migrate(database, [...migrations, { version: 11, sql: "CREATE TABLE test_failure (id INTEGER); INVALID SQL;" }])).toThrow(/INVALID.*syntax error/);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
    expect(database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()).toEqual([]);
    migrate(database);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(10);
    expect(() => migrate(database, [{ version: 2, sql: "SELECT 1" }])).toThrow("sequence");
  });

  test("rejects nested transactions and rolls back", () => {
    using database = new Database(":memory:");
    database.exec("CREATE TABLE sample (id INTEGER)");
    expect(() =>
      atomic(database, () => {
        database.exec("INSERT INTO sample (id) VALUES (1)");
        atomic(database, () => database.exec("INSERT INTO sample (id) VALUES (2)"));
      }),
    ).toThrow("Nested");
    expect(database.prepare("SELECT * FROM sample").all()).toEqual([]);
  });

  test("rejects asynchronous transaction results before committing", () => {
    using database = new Database(":memory:");
    database.exec("CREATE TABLE sample (id INTEGER)");
    expect(() =>
      atomic(database, () => {
        database.exec("INSERT INTO sample (id) VALUES (1)");
        return Promise.resolve();
      }),
    ).toThrow("Async");
    expect(database.prepare("SELECT * FROM sample").all()).toEqual([]);
  });
});

test("deduplicates source updates without message IDs only for inbound user messages", () => {
  storage.addMessage(message({ source_update_id: "123" }));
  expect(() => storage.addMessage(message({ source_update_id: "123" }))).toThrow("UNIQUE constraint failed: messages.conversation_id, messages.source_update_id");
  expect(storage.addMessage(message({ source_update_id: "123", role: "assistant" })).role).toBe("assistant");
});

test("persists inbound memory in the same update transaction", () => {
  const processedUpdate = update();
  const incoming = message({ source_update_id: processedUpdate.update_id });
  const duplicateJobs = [{ update: processedUpdate, jobs: [job(), job()], messages: [incoming] }];
  const wrongMessage = [{ update: processedUpdate, jobs: [], messages: [message()] }];
  const validBatch = [{ update: processedUpdate, jobs: [job()], messages: [incoming] }];

  expect(() => storage.commitUpdates(processedUpdate.bot_id, undefined, duplicateJobs, at)).toThrow("UNIQUE constraint failed: jobs.");
  expect(storage.history(conversation)).toEqual([]);
  expect(storage.hasUpdate(processedUpdate.bot_id, processedUpdate.update_id)).toBe(false);

  expect(() => storage.commitUpdates(processedUpdate.bot_id, undefined, wrongMessage, at)).toThrow("Mismatched update message");

  storage.commitUpdates(processedUpdate.bot_id, undefined, validBatch, at);

  expect(storage.history(conversation)).toHaveLength(1);
});

test("rejects async callbacks before executing them", () => {
  using database = new Database(":memory:");
  let called = false;
  expect(() =>
    atomic(database, async () => {
      called = true;
    }),
  ).toThrow("Async");
  expect(called).toBe(false);
});

test.each(["01", "-1", "1.0", " 3", "1e2"])("rejects noncanonical update ID %s without advancing the cursor", (id) => {
  expect(() => storage.saveCursor(identity.bot_id, undefined, [id], at)).toThrow("Invalid or unprocessed polling prefix");
  expect(storage.getCursor(identity.bot_id)).toBeUndefined();
});

test.each([1, 2, 3, 4, 5, 6, 7, 8, 9])("upgrades version %i with existing data and remains idempotent", (version) => {
  using database = new Database(":memory:");
  migrate(database, migrations.slice(0, version));
  database.exec(
    "INSERT INTO conversations(id,bot_id,mode,scope_id,updated_at) VALUES('keep','42','ordinary','100',1); INSERT INTO messages(conversation_id,role,content,created_at,turn_id) VALUES('keep','user','synthetic',1,'turn')",
  );
  migrate(database);
  migrate(database);
  expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(10);
  expect(database.prepare("SELECT content FROM messages").all()).toEqual([{ content: "synthetic" }]);
  expect(database.prepare("SELECT count(*) n FROM pragma_table_list WHERE strict=1 AND schema='main'").get()?.n).toBe(20);
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
});

test("invalid recovery, stale epoch and unrecorded prefixes leave cursor unchanged", () => {
  const first = update({ update_id: "10" });
  const cursor = storage.commitUpdates(first.bot_id, undefined, [{ update: first, jobs: [] }], at);
  const next = update({ update_id: "12" });
  expect(() => storage.commitUpdates(first.bot_id, cursor.last_committed_offset, [{ update: next, jobs: [] }], at + 1, { epoch: 1, recover: false })).toThrow("Stale polling cursor");
  expect(() => storage.commitUpdates(first.bot_id, cursor.last_committed_offset, [{ update: next, jobs: [] }], at + 1, { epoch: 0, recover: true })).toThrow("Invalid polling recovery");
  expect(() => storage.commitUpdates(first.bot_id, cursor.last_committed_offset, [{ update: update({ update_id: "9" }), jobs: [] }], at + 1)).toThrow("Invalid polling prefix");
  expect(storage.getCursor(first.bot_id)).toEqual(cursor);
  expect(storage.hasUpdate(first.bot_id, "12")).toBe(false);
});

test.each(["wrong-bot", "wrong-mode", "not-accepted", "mixed"])("rejects invalid ordinary ingress: %s", (reason) => {
  const item = update({ update_id: "10", disposition: reason === "not-accepted" ? "denied" : "accepted" });
  const incoming = {
    identity: { ...identity, bot_id: reason === "wrong-bot" ? "another" : identity.bot_id, mode: reason === "wrong-mode" ? ("inline" as const) : ("ordinary" as const) },
    messageId: "1",
    content: "synthetic",
  };
  expect(() => storage.commitUpdates(item.bot_id, undefined, [{ update: item, jobs: reason === "mixed" ? [job()] : [], incoming }], at)).toThrow("Invalid ordinary incoming update");
  expect(storage.getCursor(item.bot_id)).toBeUndefined();
  expect(storage.hasUpdate(item.bot_id, item.update_id)).toBe(false);
});

test("rejects a job from a different bot without committing the preceding message", () => {
  const other = storage.createConversation({ ...identity, bot_id: "123" });
  const item = update({ update_id: "10" });
  const incoming = message({ source_update_id: item.update_id });
  expect(() => storage.commitUpdates(item.bot_id, undefined, [{ update: item, messages: [incoming], jobs: [job({ conversation_id: other.id })] }], at)).toThrow("Mismatched job bot");
  expect(storage.history(conversation)).toEqual([]);
  expect(storage.getCursor(item.bot_id)).toBeUndefined();
  expect(storage.hasUpdate(item.bot_id, item.update_id)).toBe(false);
});

test("rolls back an entire unordered or cross-bot polling batch", () => {
  const first = update({ update_id: "10" });
  for (const last of [update({ update_id: "9" }), update({ update_id: "11", bot_id: "123" })]) {
    expect(() =>
      storage.commitUpdates(
        first.bot_id,
        undefined,
        [
          { update: first, jobs: [] },
          { update: last, jobs: [] },
        ],
        at,
      ),
    ).toThrow(/Unordered polling prefix|Mismatched update bot/);
    expect(storage.hasUpdate(first.bot_id, first.update_id)).toBe(false);
    expect(storage.getCursor(first.bot_id)).toBeUndefined();
  }
});
