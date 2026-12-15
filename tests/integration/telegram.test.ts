import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runApplication } from "../../src/application.ts";
import { Storage } from "../../src/storage/index.ts";
import { migrate, migrations } from "../../src/storage/migrations.ts";
import type { TelegramTransport } from "../../src/telegram/api.ts";
import { validEnvironment } from "../config-fixture.ts";

const identity = {
  bot_id: "42",
  mode: "ordinary",
  connection_id: "",
  scope_id: "100",
} as const;
const me = {
  id: 42,
  is_bot: true,
  first_name: "Synthetic",
  username: "synthetic_bot",
};
const update = {
  update_id: 123,
  message: {
    message_id: 1,
    chat: { id: 100, type: "private" },
    from: { id: 100, is_bot: false },
    text: "synthetic text",
  },
};
let temporaryDirectory: string;
let databasePath: string;
beforeEach(() => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "iigorbot-gateway-"));
  databasePath = join(temporaryDirectory, "test.sqlite");
});

afterEach(() => {
  rmSync(temporaryDirectory, { recursive: true, force: true });
  vi.restoreAllMocks();
});
function environment() {
  return {
    ...validEnvironment,
    TELEGRAM_OWNER_USER_ID: "100",
    SQLITE_PATH: databasePath,
  };
}
test("application commits data before confirmation, reopens and does not duplicate; closes after signal", async () => {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const offsets: (number | undefined)[] = [];
  for (let pass = 0; pass < 2; pass++) {
    const close = vi.spyOn(Storage.prototype, "close");
    const controller = new AbortController();
    let count = 0;
    const transport: TelegramTransport = {
      getMe: async () => me,
      getUpdates: async (req, signal) => {
        expect(close).not.toHaveBeenCalled();
        offsets.push(req.offset);
        if (count++ === 0) {
          return [update];
        }
        expect(signal.aborted).toBe(false);
        controller.abort();
        return [];
      },
    };
    expect(
      await runApplication({
        environment: environment(),
        transportFactory: (token) => {
          expect(token).toBe(validEnvironment.TELEGRAM_BOT_TOKEN);
          return transport;
        },
        signal: controller.signal,
        log: () => {},
      }),
    ).toBe(0);
    expect(close).toHaveBeenCalledOnce();
    close.mockRestore();
  }
  expect(offsets).toEqual([undefined, 124, 124, 124]);
  const storage = Storage.open(databasePath);
  try {
    const chat = storage.getConversation(identity);
    if (!chat) {
      throw new Error("missing chat");
    }
    expect(storage.history(chat.id)).toHaveLength(1);
    expect(storage.getCursor("42")?.last_committed_offset).toBe("124");
    expect(storage.getJob(JSON.stringify([chat.id, "1"]))?.status).toBe("queued");
  } finally {
    storage.close();
  }
  using database = new Database(databasePath);
  expect(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count).toBe(1);
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
});
test("configuration and storage failures never initialize transport", async () => {
  const transport: TelegramTransport = { getMe: vi.fn(), getUpdates: vi.fn() };
  const errors: string[] = [];
  expect(
    await runApplication({
      environment: {},
      transportFactory: () => transport,
      error: (error) => errors.push(error),
    }),
  ).toBe(1);
  writeFileSync(databasePath, "not SQLite");
  expect(
    await runApplication({
      environment: environment(),
      transportFactory: () => transport,
      error: (error) => errors.push(error),
    }),
  ).toBe(1);
  expect(transport.getMe).not.toHaveBeenCalled();
  expect(errors.join()).not.toContain(databasePath);
});
test("migration v1 preserves data and assigns epoch zero", () => {
  {
    using database = new Database(databasePath);
    migrate(database, migrations.slice(0, 1));
    database
      .prepare(`
      INSERT INTO processed_updates (bot_id, update_id, received_at, type, disposition)
      VALUES (?, ?, ?, ?, ?)
    `)
      .run("42", "10", 100, "message", "accepted");
    database
      .prepare(
        "INSERT INTO polling_cursor (bot_id, last_committed_offset, updated_at) VALUES(?,?,?)",
      )
      .run("42", "11", 100);
  }
  const storage = Storage.open(databasePath);
  try {
    expect(storage.diagnostics().schemaVersion).toBe(4);
    expect(storage.getCursor("42")).toEqual({
      bot_id: "42",
      last_committed_offset: "11",
      updated_at: 100,
      epoch: 0,
    });
    expect(storage.hasUpdate("42", "10")).toBe(true);
  } finally {
    storage.close();
  }
});
test("actual SQLite transaction rollback also removes newly created dialogue", () => {
  const storage = Storage.open(databasePath);
  try {
    using database = new Database(databasePath);
    database.exec(
      "CREATE TRIGGER fail_job BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
    );
    expect(() =>
      storage.commitUpdates(
        "42",
        undefined,
        [
          {
            update: {
              bot_id: "42",
              update_id: "123",
              received_at: 100,
              type: "message",
              disposition: "accepted",
            },
            jobs: [],
            incoming: { identity, messageId: "1", content: "synthetic" },
          },
        ],
        100,
      ),
    ).toThrow("synthetic failure");
    expect(storage.getConversation(identity)).toBeUndefined();
    expect(storage.getCursor("42")).toBeUndefined();
    expect(storage.hasUpdate("42", "123")).toBe(false);
    expect(database.prepare("SELECT COUNT(*) AS count FROM messages").get()?.count).toBe(0);
  } finally {
    storage.close();
  }
});

test("restart immediately after commit before next getUpdates preserves offset", async () => {
  const first = new AbortController();
  const before = vi.fn(async () => [update]);
  const log = (event: string) => {
    if (event.startsWith("telegram updates committed")) {
      first.abort();
    }
  };
  expect(
    await runApplication({
      environment: environment(),
      transportFactory: () => ({ getMe: async () => me, getUpdates: before }),
      signal: first.signal,
      log,
    }),
  ).toBe(0);
  expect(before).toHaveBeenCalledOnce();
  const second = new AbortController();
  const after = vi.fn(async (req: { offset?: number }) => {
    expect(req.offset).toBe(124);
    second.abort();
    return [];
  });
  expect(
    await runApplication({
      environment: environment(),
      transportFactory: () => ({ getMe: async () => me, getUpdates: after }),
      signal: second.signal,
      log: () => {},
    }),
  ).toBe(0);
  expect(after).toHaveBeenCalledOnce();
  using database = new Database(databasePath);
  expect(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count).toBe(1);
});
