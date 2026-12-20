import { JOB_ERROR, JOB_TYPE } from "../src/constants.ts";
import { validateResult } from "../src/conversation/processor.ts";
import { DEFAULT_POLICY } from "../src/preferences.ts";
import { Storage } from "../src/storage/index.ts";
import { normalizeBatch } from "../src/telegram/normalize.ts";

const [, , path, point] = process.argv;
if (!path || !point) {
  throw new Error("Missing crash fixture parameters");
}
const storage = Storage.open(path);
const now = 1_700_000_000_000;
const owner = { id: 100, is_bot: false };
const chat = { id: owner.id, type: "private" };
const updates = [1, 2].map((id) => ({ update_id: id, message: { message_id: id, from: owner, chat, date: now / 1000, text: "input" } }));
storage.commitUpdates("42", undefined, normalizeBatch(updates, "42", "100", now), now);
const queue = storage.queue({ botId: "42", ownerId: "100", types: [JOB_TYPE.ORDINARY], policy: DEFAULT_POLICY });

const at = now + 1000;
const task = queue.reserve(at, []).task;
if (!task) {
  throw new Error("No reservation");
}

function crash(boundary: string) {
  if (point === boundary) {
    process.kill(process.pid, "SIGKILL");
  }
}

crash("reserved");
if (point.startsWith("tool-")) {
  const ai = storage.ai;
  const id = ai.reserve(task, at, "text", "demo", 1);
  if (!id) {
    throw Error("missing reservation");
  }
  crash("tool-plan");
  ai.settle(id, "demo", 5, 10, 1);
  if (!ai.beginTool(task, point === "tool-search" ? "web_search" : "deepl")) {
    throw Error("tool start");
  }
  crash("tool-start");
  ai.endTool(task, "ok", 10);
  crash("tool-search");
  crash("tool-translated");
  if (!ai.reserve(task, at, "text", "demo", 1, true)) {
    throw Error("final reservation");
  }
  crash("tool-final");
}
const output = validateResult(task, { kind: "reply", texts: ["one", "two"] });
crash("processed");

if (point === "retry") {
  queue.complete(task, undefined, at, false, JOB_ERROR.TEMPORARY);
  crash("retry");
}
if (point === "failure" || point === "notifying") {
  queue.complete(task, undefined, at);
  crash("failure");
  if (queue.notifications.take(at, []).notice) {
    crash("notifying");
  }
}

queue.complete(task, output, at);
crash("outbox");
const part = queue.takePart(at, []).part;
if (part) {
  crash("sending");
  queue.delivered(part, { state: "confirmed", messageId: "90", text: "one" }, at);
  crash("receipt");
}
throw new Error("Unknown crash boundary");
