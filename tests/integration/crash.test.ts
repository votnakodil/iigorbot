import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "node:sqlite";
import { expect, test } from "vitest";
import { JOB_TYPE } from "../../src/constants.ts";
import { DEFAULT_POLICY } from "../../src/preferences.ts";
import { Storage } from "../../src/storage/index.ts";

const reservedAt = 1_700_000_001_000;
const options = { botId: "42", ownerId: "100", types: [JOB_TYPE.ORDINARY], policy: DEFAULT_POLICY };

test.each([
  "handoff-pending",
  "handoff-sending",
  "tool-plan",
  "tool-start",
  "tool-search",
  "tool-translated",
  "tool-final",
  "reserved",
  "processed",
  "outbox",
  "sending",
  "receipt",
  "retry",
  "failure",
  "notifying",
])("WAL survives process death at %s", (point) => {
  const directory = mkdtempSync(join(tmpdir(), "wal-"));
  const path = join(directory, "queue.db");
  try {
    const child = spawnSync(process.execPath, ["tests/crash-worker.ts", path, point], { timeout: 10000 });
    expect(child.signal, child.stderr.toString()).toBe("SIGKILL");
    const storage = Storage.open(path);
    try {
      const queue = storage.queue(options);
      using database = new Database(path);
      expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      const id = String(database.prepare("SELECT id FROM jobs WHERE leader_id IS NULL").get()?.id);
      const now = reservedAt + 300_000;
      queue.notifications.recover(now);
      queue.recover(now, []);
      expect(queue.recover(now, [])).toEqual({});
      if (point.startsWith("handoff-")) {
        expect(database.prepare("SELECT allow_auto FROM chat_settings").get()?.allow_auto).toBe(0);
        expect(storage.getOutbox(id)).toEqual([]);
        const notice = queue.notifications.take(now, []).notice;
        if (point === "handoff-pending") {
          expect(notice).toMatchObject({ target: "100", reason: "handoff", peer: "200" });
        } else {
          expect(notice).toBeUndefined();
          expect(database.prepare("SELECT state FROM notifications").get()?.state).toBe("uncertain");
        }
        expect(queue.notifications.take(now + 70000, []).notice).toBeUndefined();
        return;
      }
      expect(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count).toBe(2);

      if (point.startsWith("tool-")) {
        const task = queue.reserve(now + 2000, []).task;
        if (!task) {
          throw Error("recovery failed");
        }
        expect(storage.ai.reserve(task, now, "text", "demo", 1)).toBeUndefined();
        if (point !== "tool-plan") {
          expect(storage.ai.beginTool(task, "deepl")).toBe(false);
        }
        if (point === "tool-final" || point === "tool-start") {
          expect(storage.ai.reserve(task, now, "text", "demo", 1, true)).toBeUndefined();
        }
        expect(database.prepare("SELECT count(*) n FROM ai_usage WHERE cost IS NULL").get()?.n).toBe(point === "tool-plan" || point === "tool-final" ? 1 : 0);
        return;
      }
      if (point === "reserved" || point === "processed" || point === "retry") {
        const due = (point === "retry" ? reservedAt : now) + 2000;
        expect(queue.reserve(due - 1, [])).toEqual({ at: due });
        expect(queue.reserve(due, []).task).toMatchObject({ id, attempt: 2, messages: [{ messageId: "1" }, { messageId: "2" }] });
        expect(queue.reserve(due, [])).toEqual({});
        return;
      }

      expect(queue.reserve(now, [])).toEqual({});
      if (point === "outbox" || point === "receipt") {
        const part = queue.takePart(now, []).part;
        expect(part?.content).toBe(point === "receipt" ? "two" : "one");
        if (point === "receipt") {
          expect(storage.getOutbox(id)[0]).toMatchObject({ telegram_message_id: "90", sent_at: reservedAt, state: "sent" });
        }
        return;
      }

      expect(queue.takePart(now, [])).toEqual({});
      if (point === "sending") {
        expect(storage.getOutbox(id).map((part) => part.state)).toEqual(["uncertain", "cancelled"]);
        expect(storage.getJob(id)?.status).toBe("uncertain");
      } else {
        expect(storage.getJob(id)?.status).toBe("dead");
      }

      const state = database.prepare("SELECT state FROM notifications").all();
      expect(state).toEqual([{ state: point === "notifying" ? "uncertain" : "pending" }]);
      expect(Boolean(queue.notifications.take(now, []).notice)).toBe(point !== "notifying");
      expect(queue.notifications.take(now, [])).toEqual({});
    } finally {
      storage.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
