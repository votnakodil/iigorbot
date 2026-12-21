import { GrammyError, HttpError } from "grammy";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DAY_MS } from "../../src/constants.ts";
import { Storage } from "../../src/storage/index.ts";
import { createTelegramTransport, type PollingRequest, request, type TelegramTransport } from "../../src/telegram/api.ts";
import { parseCommand } from "../../src/telegram/commands.ts";
import { TelegramGateway } from "../../src/telegram/index.ts";
import { normalizeBatch } from "../../src/telegram/normalize.ts";

const me = { id: 42, is_bot: true, first_name: "Test", username: "test_bot" };
const identity = { bot_id: "42", mode: "ordinary", connection_id: "", scope_id: "100" } as const;

function message(update_id: number, message_id: number, from = 100, type = "private", chatId = from, text = "hello") {
  return { update_id, message: { message_id, from: { id: from, is_bot: false }, chat: { id: chatId, type }, text } };
}

let storage: Storage;
let abort: AbortController;
let clock: number;
let calls: PollingRequest[];

beforeEach(() => {
  storage = Storage.open(":memory:");
  abort = new AbortController();
  clock = 10 * DAY_MS;
  calls = [];
});

afterEach(() => {
  storage.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function gateway(batches: unknown[], bot = me) {
  const transport: TelegramTransport = {
    getMe: async () => bot,
    getUpdates: async (req) => {
      calls.push(req);
      if (batches.length === 0) {
        abort.abort();
        return [];
      }
      return batches.shift();
    },
  };

  return new TelegramGateway({ storage, ownerId: "100", transport, now: () => clock });
}

test("normalizes ordinary and business IDs, negative chat ID, and rejects unsupported events", () => {
  const ordinary = message(1, 2);
  const business = { update_id: 2, business_message: { ...ordinary.message, business_connection_id: "biz", chat: { id: -123, type: "supergroup" } } };
  const rows = normalizeBatch([ordinary, business, { update_id: 3, future_event: {} }], "42", "100", clock);
  expect(rows[0]?.normalized?.identity).toEqual(identity);
  expect(rows[1]?.normalized?.identity).toEqual({ bot_id: "42", mode: "business", scope_id: "-123", connection_id: "biz" });
  expect(rows[1]?.update.disposition).toBe("unsupported");
  expect(rows[2]?.update.type).toBe("unknown");
});

test("invalid envelopes fail without acknowledging", () => {
  expect(() => normalizeBatch([{ update_id: Number.MAX_SAFE_INTEGER + 1 }], "42", "100", clock)).toThrow("Invalid Telegram update batch");
  expect(() => normalizeBatch([message(3, 3), message(2, 2)], "42", "100", clock)).toThrow("Unordered Telegram update batch");
  expect(() => normalizeBatch({}, "42", "100", clock)).toThrow("Invalid Telegram update batch");
});

test("authorization rejects callers, missing fields, groups, bot and commands without history", async () => {
  await gateway([
    [
      message(1, 1, 101),
      { update_id: 2, message: {} },
      message(3, 3, 100, "group", -100),
      message(4, 4, 42),
      message(5, 5, 100, "private", 100, "/start"),
      { update_id: 6, business_message: { ...message(6, 6).message, business_connection_id: "test" } },
      { update_id: 7, inline_query: {} },
    ],
  ]).run(abort.signal);
  const administrativeChat = storage.getConversation(identity);
  expect(administrativeChat).toBeDefined();
  if (administrativeChat) {
    expect(storage.history(administrativeChat.id)).toEqual([]);
  }
  expect(storage.getCursor("42")?.last_committed_offset).toBe("8");
  for (let id = 1; id <= 7; id++) {
    expect(storage.hasUpdate("42", String(id))).toBe(true);
  }
});

test("persists complete prefix, gaps, duplicates and empty batches; advances only after commit", async () => {
  const first = [message(10, 1), message(12, 2)];
  const replay = [message(10, 1), message(12, 2)];
  const batches = [first, [], replay, [message(20, 3)]];

  await gateway(batches).run(abort.signal);

  expect(calls.map((call) => call.offset)).toEqual([undefined, 13, 13, 13, 21]);

  const conversation = storage.getConversation(identity);
  if (!conversation) {
    throw new Error("missing conversation");
  }
  expect(storage.history(conversation.id)).toHaveLength(3);
  const job = storage.getJob(JSON.stringify([conversation.id, "1"]));
  expect(job?.payload).toEqual({ message_id: storage.history(conversation.id)[0]?.id });
  expect(job?.generation).toBe(conversation.generation);
});

test("resumption uses saved offset and accepts new epoch with smaller and colliding IDs", async () => {
  await gateway([[message(10, 1), message(1000, 2)]]).run(abort.signal);
  abort = new AbortController();
  calls = [];
  clock += DAY_MS;
  await gateway([[]]).run(abort.signal);
  expect(calls[0]?.offset).toBe(1001);
  expect(storage.getCursor("42")?.updated_at).toBe(10 * DAY_MS);
  abort = new AbortController();
  calls = [];
  clock += 6 * DAY_MS;
  await gateway([[], [message(10, 3)], [message(10, 3)]]).run(abort.signal);
  expect(calls.map((call) => call.offset)).toEqual([undefined, undefined, 11, 11]);
  expect(storage.getCursor("42")).toMatchObject({ epoch: 1, last_committed_offset: "11" });
  expect(storage.hasUpdate("42", "10", 0)).toBe(true);
  expect(storage.hasUpdate("42", "10", 1)).toBe(true);
  const conversation = storage.getConversation(identity);
  if (!conversation) {
    throw new Error("missing conversation");
  }
  expect(storage.history(conversation.id)).toHaveLength(3);
  expect(storage.getJob(JSON.stringify([conversation.id, "1"]))).toBeDefined();
});

test("invalid getMe does not poll", async () => {
  await expect(gateway([], { ...me, is_bot: false }).run(abort.signal)).rejects.toThrow("invalid getMe");
  expect(calls).toEqual([]);
});

test("transaction failure leaves cursor and history unchanged", async () => {
  const commit = vi.spyOn(storage, "commitUpdates").mockImplementation(() => {
    throw new Error("secret");
  });

  await expect(gateway([[message(1, 1)]]).run(abort.signal)).rejects.toThrow("storage failure");

  expect(storage.getCursor("42")).toBeUndefined();
  expect(storage.getConversation(identity)).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(commit).toHaveBeenCalledOnce();
});

test("isolates bot identities", async () => {
  await gateway([[message(1, 1)]]).run(abort.signal);
  abort = new AbortController();
  await gateway([[message(1, 1)]], { ...me, id: 43 }).run(abort.signal);

  expect(storage.getConversation({ ...identity, bot_id: "43" })?.id).not.toBe(storage.getConversation(identity)?.id);
  expect(storage.getCursor("43")?.last_committed_offset).toBe("2");
});

test("retry network, 429 and 5xx; do not disclose API payload", async () => {
  vi.useFakeTimers();
  const failure = (code: number, retry_after?: number) =>
    new GrammyError("secret", { ok: false, error_code: code, description: "secret", ...(retry_after === undefined ? {} : { parameters: { retry_after } }) }, "getUpdates", {});
  const action = vi
    .fn()
    .mockRejectedValueOnce(new HttpError("secret", new Error("secret")))
    .mockRejectedValueOnce(failure(429, 2))
    .mockRejectedValueOnce(failure(500))
    .mockResolvedValue("ok");
  const logs: string[] = [];
  const pending = request(action, abort.signal, (entry) => logs.push(entry));
  const result = expect(pending).resolves.toBe("ok");
  await vi.runAllTimersAsync();
  await result;
  expect(action).toHaveBeenCalledTimes(4);
  expect(logs.join()).not.toContain("secret");
});

test.each([409, 401, 403])("stops on Telegram error %s", async (code) => {
  const action = vi.fn().mockRejectedValue(new GrammyError("secret", { ok: false, error_code: code, description: "secret" }, "getUpdates", {}));
  await expect(request(action, abort.signal, () => {})).rejects.not.toThrow("secret");
  expect(action).toHaveBeenCalledOnce();
});

test("cancels retry wait", async () => {
  const action = vi.fn().mockRejectedValue(new HttpError("secret", new Error("secret")));
  const result = expect(request(action, abort.signal, () => {})).rejects.toThrow();
  await Promise.resolve();
  abort.abort();
  await result;
  expect(action).toHaveBeenCalledOnce();
});

test("cancels active getUpdates and prevents concurrent loop", async () => {
  let started = () => {};
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const transport: TelegramTransport = {
    getMe: async () => me,
    getUpdates: async (_req, signal) =>
      new Promise((_, reject) => {
        started();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  };
  const poller = new TelegramGateway({ storage, transport, ownerId: "100" });
  const running = poller.run(abort.signal);
  await ready;
  await expect(poller.run(abort.signal)).rejects.toThrow("already active");
  abort.abort();
  await running;
  expect(storage.getCursor("42")).toBeUndefined();
});

test("grammY uses injected fetch for getMe and getUpdates with no network", async () => {
  const fake = vi.fn(async (url: string | URL, options: unknown) => {
    expect(options).toMatchObject({ method: "POST" });
    if (String(url).endsWith("/getMe")) {
      return Response.json({ ok: true, result: me });
    }
    expect(String(url).endsWith("/getUpdates")).toBe(true);
    return Response.json({ ok: true, result: [message(1, 1)] });
  });
  const api = createTelegramTransport("42:synthetic", fake);
  expect(await api.getMe(abort.signal)).toEqual(me);
  expect(await api.getUpdates({ timeout: 30, limit: 100, allowed_updates: ["message"], offset: 1 }, abort.signal)).toEqual([message(1, 1)]);
  expect(fake).toHaveBeenCalledTimes(2);
  abort.abort();
  await expect(api.getMe(abort.signal)).rejects.toThrow();
  expect(fake).toHaveBeenCalledTimes(2);
});

test("retry_after controls retry timing", async () => {
  vi.useFakeTimers();
  const action = vi
    .fn()
    .mockRejectedValueOnce(new GrammyError("secret", { ok: false, error_code: 429, description: "secret", parameters: { retry_after: 3 } }, "getUpdates", {}))
    .mockResolvedValue("ok");
  const pending = request(action, abort.signal, () => {});
  await vi.advanceTimersByTimeAsync(2999);
  expect(action).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toBe("ok");
  expect(action).toHaveBeenCalledTimes(2);
});

test("grammY transport forwards cancellation without contacting Telegram", async () => {
  let ready = () => {};
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const api = createTelegramTransport("42:synthetic", async (_url, options) => {
    if (
      !options ||
      typeof options !== "object" ||
      !("signal" in options) ||
      !options.signal ||
      typeof options.signal !== "object" ||
      !("addEventListener" in options.signal) ||
      typeof options.signal.addEventListener !== "function"
    ) {
      throw new Error("missing signal");
    }
    const signal = options.signal;
    const addListener = signal.addEventListener;
    return new Promise<Response>((_, reject) => {
      if (typeof addListener !== "function") {
        throw new Error("missing listener");
      }
      addListener.call(signal, "abort", () => reject(new Error("mock cancelled")), { once: true });
      ready();
    });
  });
  const result = expect(api.getUpdates({ timeout: 30, limit: 100, allowed_updates: ["message"] }, abort.signal)).rejects.toThrow();
  await started;
  abort.abort();
  await result;
});

test.each([
  ["/START@TeSt_BoT hello", "start"],
  ["/start@someone_else", "other"],
  ["/_a1", "unknown"],
  ["/start-here", undefined],
  ["/команда", undefined],
  ["/start@", undefined],
] as const)("keeps the command boundary and username rules for %s", (text, expected) => {
  expect(parseCommand(text, "test_bot")).toBe(expected);
});

test("an unrelated entity cannot authorize command parsing", () => {
  expect(parseCommand("/start", "test_bot", [{ type: "bold", offset: 0, length: 6 }])).toBeUndefined();
});

test("reserves room for the next update offset", () => {
  const last = Number.MAX_SAFE_INTEGER - 1;
  expect(normalizeBatch([message(last, 1)], "42", "100", clock)[0]?.update.update_id).toBe(String(last));
  expect(() => normalizeBatch([message(last + 1, 2)], "42", "100", clock)).toThrow("Invalid Telegram update batch");
});

test("rejects invalid administrative destinations before opening a connection", async () => {
  const fetch = vi.fn();
  const transport = createTelegramTransport("42:synthetic", fetch);
  const keyboard = { inline_keyboard: [] };
  await expect(transport.sendAdminMessage("-100", "text", keyboard, abort.signal)).rejects.toThrow();
  await expect(transport.editAdminMessage("100", 0, "text", keyboard, abort.signal)).rejects.toThrow();
  await expect(transport.sendMessage({ mode: "business", chatId: "100", connectionId: "" }, "text", abort.signal)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test("does not start a second Gateway for the same bot identity", async () => {
  const ready = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<unknown>();
  const transport: TelegramTransport = {
    getMe: async () => me,
    getUpdates: async () => {
      ready.resolve();
      return stop.promise;
    },
  };
  const first = new TelegramGateway({ storage, transport, ownerId: "100" });
  const running = first.run(abort.signal);
  await ready.promise;
  try {
    await expect(gateway([]).run(new AbortController().signal)).rejects.toThrow("poller already active");
    expect(calls).toEqual([]);
  } finally {
    abort.abort();
    stop.resolve([]);
    await running;
  }
  abort = new AbortController();
  await expect(gateway([]).run(abort.signal)).resolves.toBeUndefined();
});

test("cannot poll after the clock moved backwards from a committed cursor", async () => {
  await gateway([[message(1, 1)]]).run(abort.signal);
  abort = new AbortController();
  calls = [];
  clock--;
  await expect(gateway([]).run(abort.signal)).rejects.toThrow("clock moved backwards");
  expect(calls).toEqual([]);
  expect(storage.getCursor("42")?.last_committed_offset).toBe("2");
});

test("recomputes offset after retry crosses the recovery period", async () => {
  await gateway([[message(100, 1)]]).run(abort.signal);
  abort = new AbortController();
  clock += 5 * DAY_MS - 100;
  calls = [];
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const transport: TelegramTransport = {
    getMe: async () => me,
    getUpdates: async (req) => {
      calls.push(req);
      if (calls.length === 1) {
        throw new HttpError("temporary", new Error());
      }
      abort.abort();
      return [];
    },
  };
  const running = new TelegramGateway({ storage, transport, ownerId: "100", now: () => clock }).run(abort.signal);
  await vi.advanceTimersByTimeAsync(0);
  clock += 250;
  await vi.advanceTimersByTimeAsync(250);
  await running;
  expect(calls.map((c) => c.offset)).toEqual([101, undefined]);
  expect(storage.getCursor("42")?.last_committed_offset).toBe("101");
});

test("rejects out-of-range reaction chats and whitespace Business connections before HTTP", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true, result: true }));
  const transport = createTelegramTransport("42:synthetic", fetch);
  expect(await transport.setMessageReaction({ mode: "ordinary", chatId: "9007199254740993", messageId: "1" }, "👍", abort.signal)).toBe(false);
  await expect(transport.sendMessage({ mode: "business", chatId: "100", connectionId: "  " }, "text", abort.signal)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test.each([400, 408, 429, 500])("classifies edit and reaction transport failures %i", async (code) => {
  const fetch = vi.fn(async () => Response.json({ ok: false, error_code: code, description: "private detail", parameters: { retry_after: 3 } }));
  const transport = createTelegramTransport("42:synthetic", fetch);
  const edit = transport.editInlineMessage("inline", "text", abort.signal);
  await expect(edit).rejects.toMatchObject(code === 400 ? { code: "outbound operation refused" } : code === 429 ? { retryMs: 3000 } : { code: "outbound operation failed or uncertain" });
  const dest = { mode: "ordinary", chatId: "100", messageId: "1" } as const;
  if (code === 400) {
    expect(await transport.setMessageReaction(dest, "👍", abort.signal)).toBe(false);
  } else {
    await expect(transport.setMessageReaction(dest, "👍", abort.signal)).rejects.not.toThrow("private detail");
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});
