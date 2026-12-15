import { Database } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  type ConversationIdentity,
  type Job,
  type MessageInput,
  type Outbox,
  type Settings,
  Storage,
  type UpdateInput,
} from "../../src/storage/index.ts";
import { atomic, migrate, migrations } from "../../src/storage/migrations.ts";

const identity: ConversationIdentity = {
  bot_id: "90071992547409999",
  mode: "ordinary",
  connection_id: "",
  scope_id: "90071992547409997",
};
const at = 1700000000000;
let storage: Storage;
let conversation: string;

function message(overrides: Partial<MessageInput> = {}): MessageInput {
  return {
    conversation_id: conversation,
    role: "user",
    source_update_id: null,
    source_message_id: null,
    content: "synthetic",
    created_at: at,
    turn_id: "turn-1",
    ...overrides,
  };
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
  return {
    id: "part-1",
    job_id: "job-1",
    part: 0,
    destination: identity,
    content: "synthetic",
    state: "pending",
    attempts: 0,
    telegram_message_id: null,
    sent_at: null,
    generation: 0,
    ...overrides,
  };
}

function update(overrides: Partial<UpdateInput> = {}): UpdateInput {
  return {
    bot_id: identity.bot_id,
    update_id: "90071992547410001",
    received_at: at,
    type: "message",
    disposition: "accepted",
    ...overrides,
  };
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
    const ids = variants.map((v) => storage.createConversation(v, at).id);
    expect(new Set(ids).size).toBe(variants.length);
    for (const v of variants) {
      const row = storage.getConversation(v);
      expect(row).toMatchObject(v);
      expect(row?.id).toBe(storage.createConversation(v, at + 1).id);
    }
    expect(
      storage.getConversation({ ...identity, scope_id: "missing" }),
    ).toBeUndefined();
    expect(() =>
      storage.createConversation({ ...identity, mode: "business" }),
    ).toThrow();
    expect(() =>
      storage.createConversation({ ...identity, connection_id: "unexpected" }),
    ).toThrow();
  });

  test("orders same timestamps by insertion and returns complete latest turns", () => {
    storage.addMessage(message({ content: "1" }));
    storage.addMessage(message({ content: "2", turn_id: "turn-2" }));
    storage.addMessage(message({ content: "3", turn_id: "turn-2" }));
    storage.addMessage(message({ content: "4", turn_id: "turn-3" }));
    storage.addMessage(
      message({ content: "5", turn_id: "turn-3", role: "assistant" }),
    );
    expect(storage.history(conversation).map((v) => v.content)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(
      storage.recentInteractions(conversation).map((v) => v.content),
    ).toEqual(["2", "3", "4", "5"]);
    expect(
      storage.recentInteractions(conversation, 1).map((v) => v.content),
    ).toEqual(["4", "5"]);
    expect(() => storage.recentInteractions(conversation, 0)).toThrow();
  });

  test("deduplicates only source messages in the same conversation", () => {
    const other = storage.createConversation({
      ...identity,
      scope_id: "other",
    }).id;
    const externalId = "90071992547409999";
    storage.addMessage(
      message({ source_message_id: externalId, source_update_id: "123" }),
    );
    expect(() =>
      storage.addMessage(message({ source_message_id: externalId })),
    ).toThrow();
    expect(
      storage.addMessage(
        message({ conversation_id: other, source_message_id: externalId }),
      ).source_message_id,
    ).toBe(externalId);
    expect(() =>
      storage.addMessage(message({ conversation_id: "missing" })),
    ).toThrow();
  });

  test("sets state and clears only target history, increments generation and cancels pending work", () => {
    const other = storage.createConversation({
      ...identity,
      scope_id: "other",
    }).id;
    storage.addMessage(message());
    storage.addMessage(message({ conversation_id: other }));
    storage.saveJobWithOutbox(job(), [part()]);
    storage.saveJobWithOutbox(
      job({ id: "job-2", idempotency_key: "key-2", status: "uncertain" }),
      [part({ id: "part-2", job_id: "job-2", state: "uncertain" })],
    );
    storage.addJob(job({ id: "other-job", conversation_id: other }));
    expect(
      storage.setConversationState(conversation, "active", at + 100, at),
    ).toMatchObject({ state: "active", manual_until: at + 100 });
    expect(storage.clearHistory(conversation, at + 1).generation).toBe(1);
    expect(storage.history(conversation)).toEqual([]);
    expect(storage.history(other)).toHaveLength(1);
    expect(storage.getJob("job-1")?.status).toBe("cancelled");
    expect(storage.getOutbox("job-1")[0]?.state).toBe("cancelled");
    expect(storage.getJob("job-2")?.status).toBe("uncertain");
    expect(storage.getOutbox("job-2")[0]?.state).toBe("uncertain");
    expect(storage.getJob("other-job")?.status).toBe("queued");
    expect(storage.incrementGeneration(conversation, at + 2).generation).toBe(
      2,
    );
    expect(() =>
      storage.addJob(job({ id: "stale", idempotency_key: "stale" })),
    ).toThrow("Stale");
  });

  test("keeps stored settings per dialog with independent tool policies", () => {
    const settings: Settings = {
      conversation_id: conversation,
      allow_auto: true,
      tool_policy: { tavily: true, wikipedia: false, deepl: true },
      owner_pause: false,
      style: { mode: "synthetic" },
      retention: null,
    };
    expect(storage.getSettings(conversation)).toBeUndefined();
    storage.saveSettings(settings);
    expect(storage.getSettings(conversation)).toEqual(settings);
    storage.saveSettings({ ...settings, allow_auto: false, owner_pause: true });
    expect(storage.getSettings(conversation)).toMatchObject({
      allow_auto: false,
      owner_pause: true,
    });
    expect(storage.getSettings("other")).toBeUndefined();
    expect(() =>
      storage.saveSettings({ ...settings, conversation_id: "other" }),
    ).toThrow();
  });

  test("stores SQL metacharacters literally", () => {
    const payload = "'; DROP TABLE conversations; --";
    const row = storage.addMessage(message({ content: payload }));
    expect(row.content).toBe(payload);
    expect(storage.history(conversation)).toHaveLength(1);
    expect(
      storage.createConversation({ ...identity, scope_id: payload }).scope_id,
    ).toBe(payload);
  });
});

describe("jobs, outbox and updates", () => {
  test("deduplicates per bot and validates cursor prefix", () => {
    const u = update();
    expect(storage.registerUpdate(u)).toBe(true);
    expect(storage.registerUpdate(u)).toBe(false);
    expect(storage.registerUpdate({ ...u, bot_id: "different" })).toBe(true);
    expect(storage.hasUpdate(u.bot_id, u.update_id)).toBe(true);
    expect(storage.getCursor(u.bot_id)).toBeUndefined();
    expect(() =>
      storage.saveCursor(u.bot_id, undefined, ["1", u.update_id], at),
    ).toThrow();
    const cursor = storage.saveCursor(u.bot_id, undefined, [u.update_id], at);
    expect(cursor.last_committed_offset).toBe("90071992547410002");
    expect(storage.getCursor(u.bot_id)).toEqual(cursor);
    expect(() => storage.saveCursor(u.bot_id, undefined, [], at)).toThrow(
      "Stale",
    );
    expect(() =>
      storage.saveCursor(
        u.bot_id,
        cursor.last_committed_offset,
        [u.update_id],
        at,
      ),
    ).toThrow();
    expect(storage.getCursor("different")).toBeUndefined();
  });

  test("commits ordered updates, jobs and cursor together and does not reinsert a recorded update", () => {
    const u = update();
    const c = storage.commitUpdates(
      u.bot_id,
      undefined,
      [{ update: u, jobs: [job()] }],
      at,
    );
    expect(storage.hasUpdate(u.bot_id, u.update_id)).toBe(true);
    expect(storage.getJob("job-1")).toEqual(job());
    expect(c.last_committed_offset).toBe("90071992547410002");
    const next = update({ update_id: "90071992547410004" });
    storage.registerUpdate(next);
    storage.commitUpdates(
      u.bot_id,
      c.last_committed_offset,
      [{ update: next, jobs: [job()] }],
      at + 1,
    );
    expect(storage.getCursor(u.bot_id)?.last_committed_offset).toBe(
      "90071992547410005",
    );
  });

  test("rolls back all writes on duplicate job or unordered prefix", () => {
    const u = update();
    const next = update({ update_id: "90071992547410002" });
    expect(() =>
      storage.commitUpdates(
        u.bot_id,
        undefined,
        [
          { update: u, jobs: [job()] },
          { update: next, jobs: [job({ id: "job-2" })] },
        ],
        at,
      ),
    ).toThrow();
    expect(storage.hasUpdate(u.bot_id, u.update_id)).toBe(false);
    expect(storage.hasUpdate(u.bot_id, next.update_id)).toBe(false);
    expect(storage.getJob("job-1")).toBeUndefined();
    expect(storage.getCursor(u.bot_id)).toBeUndefined();
    expect(() =>
      storage.commitUpdates(
        u.bot_id,
        undefined,
        [
          { update: next, jobs: [] },
          { update: u, jobs: [] },
        ],
        at,
      ),
    ).toThrow();
    expect(storage.hasUpdate(u.bot_id, next.update_id)).toBe(false);
  });

  test("rejects cross-bot jobs and updates", () => {
    const other = storage.createConversation({
      ...identity,
      bot_id: "other",
    }).id;
    const u = update();
    expect(() =>
      storage.commitUpdates(
        u.bot_id,
        undefined,
        [{ update: u, jobs: [job({ conversation_id: other })] }],
        at,
      ),
    ).toThrow("Mismatched job bot");
    expect(() =>
      storage.commitUpdates("other", undefined, [{ update: u, jobs: [] }], at),
    ).toThrow("Mismatched update bot");
    expect(storage.hasUpdate(u.bot_id, u.update_id)).toBe(false);
  });

  test("keeps idempotency scoped to a conversation", () => {
    const other = storage.createConversation({
      ...identity,
      scope_id: "other",
    }).id;
    storage.addJob(job());
    expect(() => storage.addJob(job({ id: "duplicate" }))).toThrow();
    storage.addJob(job({ id: "other", conversation_id: other }));
    expect(storage.getJob("other")?.conversation_id).toBe(other);
  });

  test("saves job and ordered outbox, rejects duplicate parts and invalid destination", () => {
    expect(() =>
      storage.saveJobWithOutbox(job(), [part(), part({ id: "duplicate" })]),
    ).toThrow();
    expect(storage.getJob("job-1")).toBeUndefined();
    expect(storage.getOutbox("job-1")).toHaveLength(0);
    expect(() =>
      storage.saveJobWithOutbox(job(), [part({ job_id: "other" })]),
    ).toThrow();
    expect(() =>
      storage.saveJobWithOutbox(job(), [
        part({ destination: { ...identity, scope_id: "other" } }),
      ]),
    ).toThrow("destination");
    expect(() =>
      storage.saveJobWithOutbox(job(), [part({ generation: 1 })]),
    ).toThrow("generation");
    const second = part({ id: "part-2", part: 1 });
    storage.saveJobWithOutbox(job(), [second, part()]);
    expect(storage.getOutbox("job-1")).toEqual([part(), second]);
    expect(() =>
      storage.addOutbox(part({ id: "part-3", state: "sent", part: 3 })),
    ).toThrow();
  });
});

describe("migration and transaction mechanism", () => {
  test("rolls back schema and version on invalid migration", () => {
    using db = new Database(":memory:");
    expect(() =>
      migrate(db, [
        ...migrations,
        {
          version: 4,
          sql: "CREATE TABLE test_failure (id INTEGER); INVALID SQL;",
        },
      ]),
    ).toThrow();
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
    expect(
      db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all(),
    ).toEqual([]);
    migrate(db);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(3);
    expect(() => migrate(db, [{ version: 2, sql: "SELECT 1" }])).toThrow(
      "sequence",
    );
  });

  test("rejects nested transactions and rolls back", () => {
    using db = new Database(":memory:");
    db.exec("CREATE TABLE sample (id INTEGER)");
    expect(() =>
      atomic(db, () => {
        db.exec("INSERT INTO sample VALUES (1)");
        atomic(db, () => db.exec("INSERT INTO sample VALUES (2)"));
      }),
    ).toThrow("Nested");
    expect(db.prepare("SELECT * FROM sample").all()).toEqual([]);
  });

  test("rejects asynchronous transaction results before committing", () => {
    using db = new Database(":memory:");
    db.exec("CREATE TABLE sample (id INTEGER)");
    expect(() =>
      atomic(db, () => {
        db.exec("INSERT INTO sample VALUES (1)");
        return Promise.resolve();
      }),
    ).toThrow("Async");
    expect(db.prepare("SELECT * FROM sample").all()).toEqual([]);
  });
});

test("deduplicates source updates without message IDs only for inbound user messages", () => {
  storage.addMessage(message({ source_update_id: "123" }));
  expect(() =>
    storage.addMessage(message({ source_update_id: "123" })),
  ).toThrow();
  expect(
    storage.addMessage(message({ source_update_id: "123", role: "assistant" }))
      .role,
  ).toBe("assistant");
});

test("persists inbound memory in the same update transaction", () => {
  const u = update();
  const incoming = message({ source_update_id: u.update_id });
  expect(() =>
    storage.commitUpdates(
      u.bot_id,
      undefined,
      [{ update: u, jobs: [job(), job()], messages: [incoming] }],
      at,
    ),
  ).toThrow();
  expect(storage.history(conversation)).toEqual([]);
  expect(storage.hasUpdate(u.bot_id, u.update_id)).toBe(false);
  expect(() =>
    storage.commitUpdates(
      u.bot_id,
      undefined,
      [{ update: u, jobs: [], messages: [message()] }],
      at,
    ),
  ).toThrow("Mismatched update message");
  storage.commitUpdates(
    u.bot_id,
    undefined,
    [{ update: u, jobs: [job()], messages: [incoming] }],
    at,
  );
  expect(storage.history(conversation)).toHaveLength(1);
});

test("rejects async callbacks before executing them", () => {
  using db = new Database(":memory:");
  let called = false;
  expect(() =>
    atomic(db, async () => {
      called = true;
    }),
  ).toThrow("Async");
  expect(called).toBe(false);
});
