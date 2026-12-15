import { stdout } from "node:process";
import { expect, test, vi } from "vitest";

test("initializes the application and writes the startup message", async () => {
  const write = vi.spyOn(stdout, "write").mockReturnValue(true);
  try {
    await import("../src/main.ts");
    expect(write).toHaveBeenCalledExactlyOnceWith("iigorbot initialized\n");
  } finally {
    write.mockRestore();
  }
});
