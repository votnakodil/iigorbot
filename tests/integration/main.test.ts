import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { validEnvironment } from "../config-fixture.ts";

const entry = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

function run(environment: NodeJS.ProcessEnv, cwd?: string) {
  const directory = cwd ?? mkdtempSync(join(tmpdir(), "iigorbot-config-test-"));
  try {
    return spawnSync(process.execPath, ["--env-file-if-exists=.env", entry], {
      env: {
        ...environment,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
      },
      cwd: directory,
      encoding: "utf8",
    });
  } finally {
    if (cwd === undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

test("initializes with synthetic configuration", () => {
  const result = run(validEnvironment);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("iigorbot initialized");
  expect(result.stderr).not.toContain(validEnvironment.TELEGRAM_BOT_TOKEN);
  expect(result.stderr).not.toContain("Invalid or missing configuration");
});

test("exits nonzero on missing configuration", () => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", validEnvironment.TELEGRAM_BOT_TOKEN);
  try {
    const result = run({});
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("TELEGRAM_BOT_TOKEN");
    expect(result.stderr).toContain("TELEGRAM_OWNER_USER_ID");
    expect(result.stderr).not.toContain(validEnvironment.TELEGRAM_BOT_TOKEN);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("exits nonzero without exposing invalid secret inputs", () => {
  const secret = "synthetic-invalid-secret";
  const result = run({ ...validEnvironment, TELEGRAM_BOT_TOKEN: secret });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("TELEGRAM_BOT_TOKEN");
  expect(result.stderr).not.toContain(secret);
});

test("process environment overrides an optional local env file", () => {
  const cwd = mkdtempSync(join(tmpdir(), "iigorbot-config-test-"));
  try {
    writeFileSync(join(cwd, ".env"), "NODE_ENV=invalid\n");
    expect(run(validEnvironment, cwd).status).toBe(0);
    const result = run({ ...validEnvironment, NODE_ENV: undefined }, cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NODE_ENV");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
