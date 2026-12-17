import { expect, test, vi } from "vitest";
import { runApplication } from "../../src/application.ts";
import * as config from "../../src/config/index.ts";
import { Storage } from "../../src/storage/index.ts";
import { validEnvironment } from "../config-fixture.ts";

test("propagates unexpected startup failures instead of treating them as configuration errors", async () => {
  const failure = new Error("Unexpected configuration loader failure");
  const load = vi.spyOn(config, "loadConfig").mockImplementation(() => {
    throw failure;
  });

  try {
    await expect(import("../../src/main.ts")).rejects.toBe(failure);
  } finally {
    load.mockRestore();
  }
});

test("plain startup writes only the ready message and restores signal handlers", async () => {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    expect(await runApplication({ environment: { ...validEnvironment, SQLITE_PATH: ":memory:" } })).toBe(0);
    expect(output.mock.calls).toEqual([["iigorbot initialized\n"]]);
    expect(errors).not.toHaveBeenCalled();
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  } finally {
    output.mockRestore();
    errors.mockRestore();
  }
});

test("a failed SQLite close changes the exit status and keeps diagnostics private", async () => {
  const storage = Storage.open(":memory:");
  const open = vi.spyOn(Storage, "open").mockReturnValueOnce(storage);
  const close = vi.spyOn(storage, "close").mockImplementationOnce(() => {
    throw new Error("private database path");
  });
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    expect(await runApplication({ environment: { ...validEnvironment, SQLITE_PATH: ":memory:" }, log: vi.fn() })).toBe(1);
    expect(errors.mock.calls).toEqual([["Unable to initialize or close SQLite storage\n"]]);
  } finally {
    errors.mockRestore();
    open.mockRestore();
    close.mockRestore();
    storage.close();
  }
});

test("unexpected transport startup errors never expose their private details", async () => {
  const error = vi.fn();
  const status = await runApplication({
    environment: { ...validEnvironment, SQLITE_PATH: ":memory:" },
    log: vi.fn(),
    error,
    transportFactory: () => {
      throw new Error(validEnvironment.TELEGRAM_BOT_TOKEN);
    },
  });
  expect(status).toBe(1);
  expect(error.mock.calls).toEqual([["Unable to run Telegram gateway"]]);
});
