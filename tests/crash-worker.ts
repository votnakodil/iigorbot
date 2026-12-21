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
if (point.startsWith("handoff-")) {
  const identity = { bot_id: "42", mode: "business", connection_id: "biz", scope_id: "200" } as const;
  const c = storage.createConversation(identity, now);
  storage.saveSettings({ conversation_id: c.id, allow_auto: true, owner_pause: false, tool_policy: DEFAULT_POLICY.tools, style: {}, retention: {} });
  const updates = [
    { update_id: 1, business_connection: { id: "biz", user: owner, is_enabled: true, rights: { can_reply: true } } },
    {
      update_id: 2,
      business_message: { business_connection_id: "biz", message_id: 1, from: { id: 200, is_bot: false }, chat: { id: 200, type: "private" }, date: now / 1000, text: "Stop messaging me" },
    },
  ];
  storage.commitUpdates("42", undefined, normalizeBatch(updates, "42", "100", now), now);
  const queue = storage.queue({ botId: "42", ownerId: "100", types: [JOB_TYPE.BUSINESS], policy: DEFAULT_POLICY });
  const t = queue.reserve(now + 1000, []).task;
  if (!t) {
    throw Error("Missing business job");
  }
  queue.complete(t, validateResult(t, { kind: "handoff" }), now + 1000);
  crash("handoff-pending");
  if (queue.notifications.take(now + 1000, []).notice) {
    crash("handoff-sending");
  }
  throw Error("Missing handoff");
}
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
