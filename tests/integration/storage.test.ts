import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Storage } from "../../src/storage/index.ts";

let directory: string;
let path: string;
let opened: Storage | undefined;
const identity = {
  bot_id: "123",
  mode: "ordinary",
  connection_id: "",
  scope_id: "456",
} as const;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "iigorbot-storage-"));
  path = join(directory, "nested", "test.sqlite");
});
afterEach(() => {
  opened?.close();
  opened = undefined;
  rmSync(directory, { recursive: true, force: true });
});

test("creates private file and parent, uses WAL and persists across reopening", () => {
  opened = Storage.open(path);
  expect(existsSync(path)).toBe(true);
  expect(opened.diagnostics()).toEqual({
    sqliteVersion: expect.stringMatching(/^3\./),
    schemaVersion: 4,
    journalMode: "wal",
    synchronous: 2,
    foreignKeys: 1,
    busyTimeout: 2000,
  });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(directory, "nested")).mode & 0o777).toBe(0o700);
  const first = opened.createConversation(identity);
  {
    using db = new Database(path);
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe(
      "ok",
    );
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT name FROM pragma_table_list WHERE strict=1 AND schema='main'",
        )
        .all(),
    ).toHaveLength(17);
  }
  opened.close();
  opened = Storage.open(path);
  expect(opened.getConversation(identity)).toEqual(first);
});

test("enforces SQL checks, uniqueness and foreign keys", () => {
  opened = Storage.open(path);
  using db = new Database(path, { enableForeignKeyConstraints: true });
  const convo = opened.createConversation(identity);
  expect(() =>
    db
      .prepare("UPDATE conversations SET generation=-1 WHERE id=?")
      .run(convo.id),
  ).toThrow();
  expect(() =>
    db
      .prepare("UPDATE conversations SET mode='invalid' WHERE id=?")
      .run(convo.id),
  ).toThrow();
  expect(() =>
    db
      .prepare(
        "INSERT INTO conversations SELECT 'new',bot_id,mode,connection_id,scope_id,state,generation,manual_until,updated_at FROM conversations",
      )
      .run(),
  ).toThrow();
  expect(() =>
    db
      .prepare(
        "INSERT INTO chat_settings VALUES('missing',1,'{}',0,'null','null')",
      )
      .run(),
  ).toThrow();
  expect(() =>
    db
      .prepare("INSERT INTO chat_settings VALUES(?,2,'{}',0,'null','null')")
      .run(convo.id),
  ).toThrow();
  expect(() =>
    db
      .prepare(
        "INSERT INTO chat_settings VALUES(?,1,'invalid',0,'null','null')",
      )
      .run(convo.id),
  ).toThrow();
});

test("refuses a newer schema and releases failed initialization connection", () => {
  opened = Storage.open(path);
  opened.close();
  {
    using db = new Database(path);
    db.exec("PRAGMA user_version=5");
  }
  expect(() => Storage.open(path)).toThrow("Unsupported database schema");
  using db = new Database(path, { timeout: 20 });
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(5);
  db.exec("BEGIN EXCLUSIVE; ROLLBACK");
});

test("online backup restores committed WAL data without overwriting destinations", async () => {
  opened = Storage.open(path);
  const row = opened.createConversation(identity);
  opened.addMessage({
    conversation_id: row.id,
    role: "user",
    source_update_id: null,
    source_message_id: "123",
    content: "backup-test",
    created_at: 123,
    turn_id: "turn",
  });
  const backup = join(directory, "restore", "backup.sqlite");
  const running = opened.backupTo(backup);
  expect(() => opened?.close()).toThrow("Backup in progress");
  await running;
  expect(statSync(backup).mode & 0o777).toBe(0o600);
  await expect(opened.backupTo(backup)).rejects.toThrow();
  const restored = Storage.open(backup);
  try {
    expect(restored.getConversation(identity)).toEqual(row);
    expect(restored.history(row.id)[0]?.content).toBe("backup-test");
  } finally {
    restored.close();
  }
  using db = new Database(backup);
  expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe(
    "ok",
  );
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("validates runtime limits and handles closed storage", async () => {
  expect(() => Storage.open(path, 0)).toThrow("Invalid interaction limit");
  opened = Storage.open(path);
  opened.close();
  await expect(
    opened.backupTo(join(directory, "backup.sqlite")),
  ).rejects.toThrow("Backup unavailable");
});
