import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Storage } from "../../src/storage/index.ts";

let temporaryDirectory: string;
let databasePath: string;
let storage: Storage | undefined;

const identity = {
  bot_id: "123",
  mode: "ordinary",
  connection_id: "",
  scope_id: "456",
} as const;

beforeEach(() => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "iigorbot-storage-"));
  databasePath = join(temporaryDirectory, "nested", "test.sqlite");
});

afterEach(() => {
  storage?.close();
  storage = undefined;
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

test("creates private file and parent, uses WAL", () => {
  storage = Storage.open(databasePath);

  expect(existsSync(databasePath)).toBe(true);
  expect(storage.diagnostics()).toEqual({
    sqliteVersion: expect.stringMatching(/^3\./),
    schemaVersion: 6,
    journalMode: "wal",
    synchronous: 2,
    foreignKeys: 1,
    busyTimeout: 2000,
  });
  expect(statSync(databasePath).mode & 0o777).toBe(0o600);
  expect(statSync(join(temporaryDirectory, "nested")).mode & 0o777).toBe(0o700);
});

test("persists a conversation across reopening", () => {
  storage = Storage.open(databasePath);

  const conversation = storage.createConversation(identity);

  storage.close();
  storage = Storage.open(databasePath);

  const restoredConversation = storage.getConversation(identity);

  expect(restoredConversation).toEqual(conversation);
});

test("stores 18 strict tables with schema 6 and valid references", () => {
  storage = Storage.open(databasePath);

  using database = new Database(databasePath);

  expect(database.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
  expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(database.prepare("SELECT name FROM pragma_table_list WHERE strict=1 AND schema='main'").all()).toHaveLength(18);
});

test("rejects duplicate conversation identities even with different ids", () => {
  storage = Storage.open(databasePath);
  storage.createConversation(identity);

  using database = new Database(databasePath);
  const copyIdentity = `
    INSERT INTO conversations(id, bot_id, mode, connection_id, scope_id, updated_at)
    SELECT 'new', bot_id, mode, connection_id, scope_id, updated_at
    FROM conversations
  `;
  const duplicate = database.prepare(copyIdentity);

  expect(() => duplicate.run()).toThrow(/UNIQUE constraint failed: conversations.bot_id, conversations.mode, conversations.connection_id, conversations.scope_id/);
});

test("enforces conversation mode, generation, required fields and STRICT types", () => {
  storage = Storage.open(databasePath);
  const conversation = storage.createConversation(identity);

  using database = new Database(databasePath);
  const setGeneration = database.prepare("UPDATE conversations SET generation = ? WHERE id = ?");
  const setMode = database.prepare("UPDATE conversations SET mode = ? WHERE id = ?");

  expect(() => setGeneration.run(-1, conversation.id)).toThrow("CHECK constraint failed: generation>=0");
  expect(() => setGeneration.run("invalid", conversation.id)).toThrow("cannot store TEXT value in INTEGER column conversations.generation");
  expect(() => setMode.run(null, conversation.id)).toThrow("NOT NULL constraint failed: conversations.mode");
  expect(() => setMode.run("invalid", conversation.id)).toThrow("CHECK constraint failed: mode IN");
});

test("enforces settings references, flags and JSON with the same valid insert", () => {
  storage = Storage.open(databasePath);
  const conversation = storage.createConversation(identity);

  using database = new Database(databasePath, { enableForeignKeyConstraints: true });
  const insertSettings = `
    INSERT INTO chat_settings (
      conversation_id, allow_auto, tool_policy, owner_pause, style, retention, access_inherited
    )
    VALUES (?, ?, ?, 0, 'null', 'null', ?)
  `;
  const insert = database.prepare(insertSettings);

  expect(() => insert.run("missing", 1, "{}", 0)).toThrow("FOREIGN KEY constraint failed");
  expect(() => insert.run(conversation.id, 2, "{}", 0)).toThrow("CHECK constraint failed: allow_auto");
  expect(() => insert.run(conversation.id, 1, "invalid", 0)).toThrow("CHECK constraint failed: json_valid(tool_policy)");
  expect(() => insert.run(conversation.id, 1, "{}", 2)).toThrow("CHECK constraint failed: access_inherited");
  expect(insert.run(conversation.id, 1, "{}", 0).changes).toBe(1);
});

test("refuses a newer schema and releases failed initialization connection", () => {
  storage = Storage.open(databasePath);
  storage.close();
  {
    using database = new Database(databasePath);
    database.exec("PRAGMA user_version=7");
  }
  expect(() => Storage.open(databasePath)).toThrow("Unsupported database schema");
  using database = new Database(databasePath, { timeout: 20 });
  expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(7);
  database.exec("BEGIN EXCLUSIVE; ROLLBACK");
});

test("online backup restores committed WAL data without overwriting destinations", async () => {
  storage = Storage.open(databasePath);
  const row = storage.createConversation(identity);
  storage.addMessage({
    conversation_id: row.id,
    role: "user",
    source_update_id: null,
    source_message_id: "123",
    content: "backup-test",
    created_at: 123,
    turn_id: "turn",
  });
  const backup = join(temporaryDirectory, "restore", "backup.sqlite");
  const running = storage.backupTo(backup);
  expect(() => storage?.close()).toThrow("Backup in progress");
  await running;
  expect(statSync(backup).mode & 0o777).toBe(0o600);
  await expect(storage.backupTo(backup)).rejects.toThrow("EEXIST");
  const restored = Storage.open(backup);
  try {
    expect(restored.getConversation(identity)).toEqual(row);
    expect(restored.history(row.id)[0]?.content).toBe("backup-test");
  } finally {
    restored.close();
  }
  using database = new Database(backup);
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("validates runtime limits and handles closed storage", async () => {
  expect(() => Storage.open(databasePath, 0)).toThrow("Invalid interaction limit");
  storage = Storage.open(databasePath);
  storage.close();
  await expect(storage.backupTo(join(temporaryDirectory, "backup.sqlite"))).rejects.toThrow("Backup unavailable");
});
