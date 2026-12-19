import { Database } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { loadConfig } from "../../src/config/index.ts";
import * as mediaModule from "../../src/llm/media.ts";
import { planMedia, prepare } from "../../src/llm/media.ts";
import { providers } from "../../src/llm/router.ts";
import { aiStore, model } from "../../src/storage/ai.ts";
import { migrate, migrations } from "../../src/storage/migrations.ts";
import { normalizeBatch } from "../../src/telegram/normalize.ts";
import { validEnvironment } from "../config-fixture.ts";

const task = {
  type: "ordinary_text" as const,
  id: "job",
  attempt: 1,
  conversation: { mode: "ordinary", id: "private-chat", bot_id: "42", scope_id: "12", connection_id: "", state: "active", generation: 1, manual_until: null, updated_at: 0 } as const,
  messages: [{ messageId: "3", date: 1, text: "Тест" }],
};
const reply = { kind: "reply", intent: "continue", texts: ["print(42)"], reactions: [] };
const response = (name = model, content = JSON.stringify(reply), finish_reason = "stop") =>
  Response.json({ model: name, choices: [{ finish_reason, message: { role: "assistant", content } }], usage: { cost: 0.0001, prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 } });
const request = vi.fn<typeof fetch>();
const signal = new AbortController().signal;
const databases: Database[] = [];
function setup(mode: "AUTO" | "LOCAL" | "CLOUD" = "AUTO") {
  const db = new Database(":memory:");
  databases.push(db);
  migrate(db, migrations.slice(0, 6));
  migrate(db);
  migrate(db);
  const ai = aiStore(db);
  ai.save("42", { ...ai.read("42"), ordinary: mode });
  vi.stubGlobal("fetch", (url: URL, init: RequestInit) => {
    if (url.pathname === "/apply-template") {
      return Response.json({ prompt: String(init.body) });
    }
    if (url.pathname === "/tokenize") {
      return Response.json({ tokens: [1] });
    }
    return request(url, init);
  });
  const run = providers(loadConfig({ ...validEnvironment, AI_API_URL: "http://localhost:8080" }), ai, { OPENROUTER_KEY_FILE: ".nvmrc" }).ordinary_text;
  return { ai, run, db };
}
afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
  request.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
test.each(["AUTO", "CLOUD", "LOCAL"] as const)("route %s", async (mode) => {
  const { run, ai, db } = setup(mode);
  request.mockResolvedValueOnce(response(mode === "LOCAL" ? "synthetic-ai-model" : model));
  expect(await run(task, signal)).toEqual(reply);
  expect(request).toHaveBeenCalledOnce();
  expect(String(request.mock.calls[0]?.[0]).includes("openrouter")).toBe(mode !== "LOCAL");
  expect(String(request.mock.calls[0]?.[1]?.body)).not.toContain("private-chat");
  expect(ai.stats(Date.now()).day.billed).toBe(mode === "LOCAL" ? 0 : 100000000);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
});
test.each([401, 402, 404, 408, 429, 500, 503, 504])("fallback and breaker %i", async (status) => {
  const { run, ai } = setup();
  request.mockResolvedValueOnce(new Response("{}", { status })).mockImplementation(async () => response("synthetic-ai-model"));
  for (let i = 0; i < 2; i++) {
    expect(await run(task, signal)).toEqual(reply);
  }
  expect(request).toHaveBeenCalledTimes(3);
  expect(ai.stats(Date.now()).month.switches).toBe(2);
});
test.each(["", "bad", "{}", '{"kind":"reply","texts":["x"],"chat_id":10}', "length"])("invalid %s", async (value) => {
  const { run } = setup();
  request.mockResolvedValueOnce(response(model, value, value === "length" ? "length" : "stop")).mockResolvedValueOnce(response("synthetic-ai-model"));
  expect(await run(task, signal)).toEqual(reply);
  expect(request).toHaveBeenCalledTimes(2);
});
test.each(["policy", "filter", "cloud", "stale", "abort"])("no fallback %s", async (reason) => {
  const { run } = setup(reason === "cloud" ? "CLOUD" : "AUTO");
  const controller = new AbortController();
  let valid = true;
  request.mockImplementationOnce(async () => {
    valid = reason !== "stale";
    if (reason === "abort") {
      controller.abort();
    }
    return reason === "filter" ? response(model, "", "content_filter") : new Response("{}", { status: reason === "policy" ? 403 : 500 });
  });
  await expect(run(task, controller.signal, () => valid)).rejects.toThrow();
  expect(request).toHaveBeenCalledOnce();
});
test("budget holds unknown costs across restart", () => {
  const { ai, db } = setup();
  const now = Date.now();
  for (let i = 0; i < 10; i++) {
    expect(ai.reserve(task, now, "text", model, 1)).toBeDefined();
  }
  expect(aiStore(db).reserve(task, now, "text", model, 1)).toBeUndefined();
  ai.settle(1, null, 0, null, null);
  expect(ai.reserve(task, now, "text", model, 1)).toBeDefined();
});
test.each(["photo", "voice", "audio", "video", "video_note", "document"])("album %s", (kind) => {
  const ref = { file_id: "synthetic" };
  const item = normalizeBatch(
    [
      {
        update_id: 1,
        message: { message_id: 3, chat: { id: 12, type: "private" }, from: { id: 12, is_bot: false }, caption: "тест", media_group_id: "album", [kind]: kind === "photo" ? [ref] : ref },
      },
    ],
    "42",
    "12",
    100,
  )[0];
  expect(item?.incoming).toMatchObject({ content: "тест", media: { kind, album: "album" } });
});
test("silent video, limits and malformed input", async () => {
  const limits = { bytes: 5000, video: 60, audio: 30 };
  const sample = { format: { format_name: "mov", duration: 40 }, streams: [{ codec_type: "video", width: 240, height: 320 }] };
  expect(planMedia(sample, limits)).toMatchObject({ audio: false, times: [5, 15, 25, 35] });
  expect(() => planMedia(sample, { ...limits, video: 10 })).toThrow();
  expect(() => planMedia({}, limits)).toThrow();
  const parts = await prepare([{ messageId: "1", date: 1, text: "caption", media: { file_id: "secret", kind: "video" } }], async () => ({ kind: "video", frames: ["one", "two"] }));
  expect(parts).toHaveLength(3);
  expect(JSON.stringify(parts)).not.toContain("secret");
});
test("one probe restores a failed model", async () => {
  vi.useFakeTimers();
  const { run } = setup();
  request
    .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "retry-after": "50" } }))
    .mockResolvedValueOnce(response("synthetic-ai-model"))
    .mockResolvedValueOnce(response("synthetic-ai-model"))
    .mockResolvedValueOnce(response());
  await run(task, signal);
  vi.advanceTimersByTime(40000);
  await run(task, signal);
  vi.advanceTimersByTime(11000);
  await run(task, signal);
  expect(request.mock.calls.map(([u]) => new URL(String(u)).hostname)).toEqual(["openrouter.ai", "localhost", "localhost", "openrouter.ai"]);
});
test("cancel during local fallback", async () => {
  const { run } = setup();
  const controller = new AbortController();
  request.mockRejectedValueOnce(new Error("dns")).mockImplementationOnce(async () => {
    controller.abort();
    return response("synthetic-ai-model");
  });
  await expect(run(task, controller.signal)).rejects.toThrow();
});
test("both providers unavailable", async () => {
  const { run, ai } = setup();
  request.mockRejectedValue(new Error("timeout"));
  await expect(run(task, signal)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
  expect(ai.stats(Date.now()).day.held).toBe(20000000000);
});
test("budget exhaustion uses local only", async () => {
  const { run, ai } = setup();
  for (let i = 0; i < 10; i++) {
    ai.reserve(task, Date.now(), "text", model, 1);
  }
  request.mockResolvedValueOnce(response("synthetic-ai-model"));
  expect(await run(task, signal)).toEqual(reply);
  expect(String(request.mock.calls[0]?.[0])).toContain("localhost");
});
test("uses precise OpenRouter billing and refreshes credits without inference", async () => {
  const { ai, run } = setup();
  request.mockResolvedValueOnce(Response.json({ data: { total_credits: 5, total_usage: 1 } }));
  expect(await ai.status.refresh?.(signal)).toBe(4);
  expect(ai.stats(Date.now()).day.calls).toBe(0);
  request.mockResolvedValueOnce(
    Response.json({ model, choices: [{ finish_reason: "stop", message: { content: JSON.stringify(reply) } }], usage: { cost: 0.00001100088, prompt_tokens: 12, completion_tokens: 3 } }),
  );
  await run(task, signal);
  expect(ai.stats(Date.now()).day.billed).toBe(11000880);
});
test("402 waits for confirmed replenishment", async () => {
  vi.useFakeTimers();
  const { run } = setup();
  request.mockResolvedValueOnce(new Response("{}", { status: 402 })).mockResolvedValueOnce(response("synthetic-ai-model"));
  await run(task, signal);
  for (const value of [0, 5]) {
    vi.advanceTimersByTime(301000);
    request.mockResolvedValueOnce(Response.json({ data: { total_credits: value, total_usage: 0 } })).mockResolvedValueOnce(response(value ? model : "synthetic-ai-model"));
    await run(task, signal);
  }
  expect(request.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual(["openrouter.ai", "localhost", "openrouter.ai", "localhost", "openrouter.ai", "openrouter.ai"]);
});
test("deduplicates owner notifications across jobs", () => {
  const { ai, db } = setup();
  db.exec("INSERT INTO conversations(id,bot_id,mode,scope_id,updated_at) VALUES('private-chat','42','ordinary','12',1)");
  for (const id of ["one", "two"]) {
    db.prepare(
      "INSERT INTO jobs(id,conversation_id,generation,type,payload,status,not_before,idempotency_key,created_at,updated_at) VALUES(?,'private-chat',1,'ordinary_text','{}','running',0,?,1,1)",
    ).run(id, id);
    ai.notify({ ...task, id }, "12", "balance", Date.now());
  }
  expect(db.prepare("SELECT owner_id,reason FROM notifications").all()).toEqual([{ owner_id: "12", reason: "balance" }]);
});
test("cloud timeout retains the reservation and uses local once", async () => {
  const { run, ai } = setup();
  request.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError")).mockResolvedValueOnce(response("synthetic-ai-model"));
  expect(await run(task, signal)).toEqual(reply);
  expect(request).toHaveBeenCalledTimes(2);
  expect(ai.stats(Date.now()).day).toMatchObject({ switches: 1, held: 20000000000, billed: 0 });
});
test("oversize media never reaches the network", async () => {
  const { run } = setup();
  await expect(run({ ...task, messages: [{ text: "caption", messageId: "5", date: 1, media: { kind: "document", file_id: "test", file_size: 20000001 } }] }, signal)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
test("missing server key falls back without exposing the secret path", async () => {
  const { ai } = setup();
  const run = providers(loadConfig({ ...validEnvironment, AI_API_URL: "http://localhost:8080" }), ai, { OPENROUTER_KEY_FILE: "/nonexistent/secret" }).ordinary_text;
  request.mockResolvedValueOnce(response("synthetic-ai-model"));
  expect(await run(task, signal)).toEqual(reply);
  expect(JSON.stringify(request.mock.calls)).not.toContain("/nonexistent");
});

test.each([3839, 3840, 3841])("local template with %i tokens and a 256 token reserve", async (size) => {
  const { run, ai } = setup("LOCAL");
  vi.spyOn(ai, "history").mockReturnValue([
    { inputs: ["older"], answers: ["one"] },
    { inputs: ["newer"], answers: ["two"] },
  ]);
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    const body = String(init.body);
    if (url.pathname === "/apply-template") {
      return Response.json({ prompt: body });
    }
    if (url.pathname === "/tokenize") {
      return Response.json({ tokens: Array(body.includes("older") ? size : 200).fill(1) });
    }
    sent.push(body);
    return response("synthetic-ai-model");
  });
  expect(await run(task, signal)).toEqual(reply);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.includes("older")).toBe(size <= 3840);
  expect(sent[0]).toContain("newer");
  expect(JSON.parse(sent[0] ?? "").messages.at(-1)).toEqual({ role: "user", content: "Тест" });
});
test.each([402, 429, 503])("rebuilds independent history on %i", async (status) => {
  const { run, ai } = setup();
  vi.spyOn(ai, "history").mockImplementation((_, cloud) => [{ inputs: [cloud ? "public" : "LOCAL_MARKER_033"], answers: ["reply"] }]);
  request.mockResolvedValueOnce(new Response("{}", { status })).mockResolvedValueOnce(response("synthetic-ai-model"));
  await run(task, signal);
  expect(request).toHaveBeenCalledTimes(2);
  expect(String(request.mock.calls[0]?.[1]?.body)).not.toContain("LOCAL_MARKER_033");
  expect(String(request.mock.calls[1]?.[1]?.body)).toContain("LOCAL_MARKER_033");
});
test.each(["Привет", "Hello 🙂", "{}", "a\nb", "SELECT * FROM t", "Если Истина Тогда", "https://example.org", "命令", "const v = 1;"])("keeps content and assigned roles for %s", async (text) => {
  const { run, ai } = setup("CLOUD");
  vi.spyOn(ai, "history").mockReturnValue([{ inputs: [text], answers: ["ok"] }]);
  request.mockResolvedValueOnce(response());
  await run(task, signal);
  const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
  expect(body.messages.slice(1)).toEqual([
    { role: "user", content: text },
    { role: "assistant", content: "ok" },
    { role: "user", content: "Тест" },
  ]);
});

test.each(["photo", "video", "voice", "audio", "video_note", "document"] as const)("prepares %s once on cloud failure", async (kind) => {
  const { ai, run } = setup();
  const audio = kind === "voice" || kind === "audio";
  const read = vi.fn(async () => ({ kind: audio ? ("audio" as const) : ("video" as const), speech: "Казань", frames: audio ? [] : ["data:image/jpeg;base64,AA=="] }));
  using reader = vi.spyOn(mediaModule, "mediaReader").mockReturnValue(read);
  using remember = vi.spyOn(ai, "remember");
  request.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  if (!audio) {
    request.mockResolvedValueOnce(Response.json({ modalities: { vision: true } }));
  }
  request.mockResolvedValueOnce(response("synthetic-ai-model"));
  const input = { ...task, messages: [{ messageId: "4", date: 1, text: "caption", media: { kind, file_id: "hidden_id" } }] };
  expect(await run(input, signal)).toEqual(reply);
  expect(reader).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  expect(remember).toHaveBeenCalledWith(input, "fallback", ["Казань"]);
  for (const call of [request.mock.calls[0], request.mock.calls.at(-1)]) {
    const body = String(call?.[1]?.body);
    expect(body).toContain("Казань");
    expect(body).not.toContain("hidden_id");
  }
});
test.each([true, false])("handles historical frame availability %s", async (available) => {
  const { run, ai } = setup("CLOUD");
  vi.spyOn(ai, "referencedMedia").mockReturnValue({ kind: "video", file_id: "old_file" });
  const read = vi.fn(async () => ({ kind: "video" as const, frames: available ? ["data:image/jpeg;base64,AA=="] : [] }));
  using reader = vi.spyOn(mediaModule, "mediaReader").mockReturnValue(read);
  request.mockResolvedValueOnce(response());
  await run(task, signal);
  expect(reader).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledWith({ kind: "video", file_id: "old_file" }, true);
  const body = String(request.mock.calls[0]?.[1]?.body);
  expect(body.includes("quotedMediaUnavailable")).toBe(!available);
  expect(body.includes("image_url")).toBe(available);
  expect(body).not.toContain("old_file");
});
test.each(["/etc/iigorbot/openrouter.key", "https://api.telegram.org/file/bot42/test", "sk-or-test"])("rejects sensitive input %s", async (text) => {
  const { run } = setup();
  await expect(run({ ...task, messages: [{ text, messageId: "1", date: 1 }] }, signal)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
test.each(["unavailable", "oversize", "cancel"])("stops before inference on %s", async (reason) => {
  const { run } = setup("LOCAL");
  const controller = new AbortController();
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    calls.push(url.pathname);
    if (reason === "unavailable") {
      return Response.json({}, { status: 503 });
    }
    if (url.pathname === "/apply-template") {
      return Response.json({ prompt: "test" });
    }
    if (reason === "cancel") {
      controller.abort();
    }
    return Response.json({ tokens: Array(3841).fill(0) });
  });
  await expect(run(task, controller.signal)).rejects.toThrow();
  expect(calls).not.toContain("/v1/chat/completions");
});
