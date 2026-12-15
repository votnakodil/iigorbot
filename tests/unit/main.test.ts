import { expect, test, vi } from "vitest";
import * as config from "../../src/config/index.ts";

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
