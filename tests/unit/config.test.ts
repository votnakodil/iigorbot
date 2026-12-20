import { describe, expect, test } from "vitest";
import { ConfigurationError, loadConfig } from "../../src/config/index.ts";
import { validEnvironment } from "../config-fixture.ts";

describe("loadConfig", () => {
  test("maps valid settings into typed groups and preserves owner ID precision", () => {
    const config = loadConfig({
      ...validEnvironment,
      LOG_LEVEL: "debug",
      SQLITE_PATH: "/data/test.sqlite",
      AI_CONTEXT_TOKENS: "2048",
      AI_TIMEOUT_MS: "2000",
      STT_TIMEOUT_MS: "3000",
      TAVILY_ENABLED: "true",
      TAVILY_API_KEY: "synthetic-search-key",
      WIKIPEDIA_ENABLED: "true",
      DEEPL_ENABLED: "true",
      DEEPL_API_KEY: "synthetic-translation-key",
      CONVERSATION_MAX_INTERACTIONS: "5",
      CONVERSATION_MANUAL_PAUSE_MS: "60000",
      CONVERSATION_MERGE_WINDOW_MS: "500",
      CONVERSATION_MERGE_MAX_WAIT_MS: "2000",
      CONVERSATION_MAX_HEAVY_OPERATIONS: "2",
    });

    expect(config).toEqual({
      application: { environment: "test", logLevel: "debug" },
      telegram: { botToken: validEnvironment.TELEGRAM_BOT_TOKEN, ownerUserId: validEnvironment.TELEGRAM_OWNER_USER_ID },
      storage: { sqlitePath: "/data/test.sqlite" },
      ai: { apiUrl: validEnvironment.AI_API_URL, modelId: validEnvironment.AI_MODEL_ID, contextTokens: 2048, timeoutMs: 2000 },
      stt: { apiUrl: validEnvironment.STT_API_URL, modelId: validEnvironment.STT_MODEL_ID, timeoutMs: 3000, language: "auto" },
      tools: { tavily: { enabled: true, apiKey: "synthetic-search-key" }, wikipedia: { enabled: true }, deepl: { enabled: true, apiKey: "synthetic-translation-key" } },
      conversation: {
        maxInteractions: 5,
        manualPauseMs: 60000,
        mergeWindowMs: 500,
        mergeMaxWaitMs: 2000,
        processorTimeoutMs: 300000,
        maxHeavyOperations: 2,
        reactionsEnabled: true,
        reactionProbability: 0.7,
      },
    });
  });

  test("uses safe defaults only for optional settings", () => {
    const config = loadConfig({ ...validEnvironment, NODE_ENV: undefined });
    expect(config.application).toEqual({ environment: "development", logLevel: "info" });
    expect(config.storage.sqlitePath).toBe("./data/iigorbot.sqlite");
    expect(config.ai.contextTokens).toBe(4096);
    expect(config.ai.timeoutMs).toBe(300000);
    expect(config.stt.timeoutMs).toBe(120000);
    expect(config.tools).toEqual({ tavily: { enabled: false, apiKey: undefined }, wikipedia: { enabled: false }, deepl: { enabled: false, apiKey: undefined } });
    expect(config.conversation).toEqual({
      maxInteractions: 10,
      manualPauseMs: 300000,
      mergeWindowMs: 1000,
      mergeMaxWaitMs: 5000,
      processorTimeoutMs: 300000,
      maxHeavyOperations: 1,
      reactionsEnabled: true,
      reactionProbability: 0.7,
    });
  });

  test.each([1, 32])("accepts a heavy operation limit of %i", (limit) => {
    const config = loadConfig({ ...validEnvironment, CONVERSATION_MAX_HEAVY_OPERATIONS: String(limit) });
    expect(config.conversation.maxHeavyOperations).toBe(limit);
  });

  test.each(["TELEGRAM_BOT_TOKEN", "TELEGRAM_OWNER_USER_ID", "AI_API_URL", "AI_MODEL_ID", "STT_API_URL", "STT_MODEL_ID"])("requires %s", (name) => {
    expect(() => loadConfig({ ...validEnvironment, [name]: undefined })).toThrow(name);
  });

  test.each([
    ["TELEGRAM_BOT_TOKEN", ""],
    ["TELEGRAM_BOT_TOKEN", "invalid"],
    ["TELEGRAM_OWNER_USER_ID", " "],
    ["TELEGRAM_OWNER_USER_ID", "-1"],
    ["TELEGRAM_OWNER_USER_ID", "1.5"],
    ["TELEGRAM_OWNER_USER_ID", "0"],
    ["TELEGRAM_OWNER_USER_ID", "001"],
    ["AI_MODEL_ID", " "],
    ["STT_MODEL_ID", ""],
    ["SQLITE_PATH", " "],
    ["AI_CONTEXT_TOKENS", "abc"],
    ["AI_CONTEXT_TOKENS", "4097"],
    ["AI_CONTEXT_TOKENS", "0"],
    ["AI_TIMEOUT_MS", "-1"],
    ["AI_TIMEOUT_MS", "600001"],
    ["AI_TIMEOUT_MS", "1.5"],
    ["AI_TIMEOUT_MS", "1e3"],
    ["STT_TIMEOUT_MS", "600001"],
    ["STT_LANGUAGE", "invalid"],
    ["STT_TIMEOUT_MS", ""],
    ["STT_TIMEOUT_MS", "9007199254740999999"],
    ["CONVERSATION_MAX_INTERACTIONS", "11"],
    ["PROCESSOR_TIMEOUT_MS", "0"],
    ["PROCESSOR_TIMEOUT_MS", "600001"],
    ["CONVERSATION_MAX_HEAVY_OPERATIONS", "0"],
    ["CONVERSATION_MAX_HEAVY_OPERATIONS", "33"],
    ["CONVERSATION_MERGE_WINDOW_MS", "-1"],
    ["CONVERSATION_MERGE_MAX_WAIT_MS", "60001"],
    ["CONVERSATION_MERGE_MAX_WAIT_MS", "500"],
    ["TAVILY_ENABLED", "yes"],
    ["WIKIPEDIA_ENABLED", ""],
    ["DEEPL_ENABLED", "1"],
    ["DEEPL_ENABLED", "TRUE"],
    ["AI_API_URL", "not a url"],
    ["AI_API_URL", "http:example.com"],
    ["STT_API_URL", "ftp://example.invalid"],
    ["STT_API_URL", "https://user:synthetic-password@example.invalid"],
    ["NODE_ENV", "staging"],
    ["LOG_LEVEL", "verbose"],
  ])("rejects an invalid %s", (name, value) => {
    expect(() => loadConfig({ ...validEnvironment, [name]: value })).toThrow(name);
  });

  test("accepts explicit false and empty optional keys independently of other tools", () => {
    const config = loadConfig({ ...validEnvironment, NODE_ENV: "production", TAVILY_ENABLED: "false", TAVILY_API_KEY: "", WIKIPEDIA_ENABLED: "true", DEEPL_ENABLED: "false", DEEPL_API_KEY: " " });
    expect(config.tools).toEqual({ tavily: { enabled: false, apiKey: undefined }, wikipedia: { enabled: true }, deepl: { enabled: false, apiKey: undefined } });
  });

  test.each([
    ["TAVILY_ENABLED", "TAVILY_API_KEY", undefined],
    ["TAVILY_ENABLED", "TAVILY_API_KEY", ""],
    ["DEEPL_ENABLED", "DEEPL_API_KEY", undefined],
    ["DEEPL_ENABLED", "DEEPL_API_KEY", " "],
  ])("requires a key when %s is true", (flag, key, value) => {
    expect(() => loadConfig({ ...validEnvironment, [flag]: "true", [key]: value })).toThrow(key);
  });

  test("does not consult process.env or retain configuration between calls", () => {
    expect(loadConfig(validEnvironment).telegram.ownerUserId).toBe(validEnvironment.TELEGRAM_OWNER_USER_ID);
    expect(loadConfig({ ...validEnvironment, TELEGRAM_OWNER_USER_ID: "123" }).telegram.ownerUserId).toBe("123");
    expect(() => loadConfig({})).toThrow(ConfigurationError);
  });

  test("reports parameter names without exposing any input values", () => {
    const secret = "synthetic-sensitive-value";
    const load = () => loadConfig({ ...validEnvironment, TELEGRAM_BOT_TOKEN: secret, AI_API_URL: `https://user:${secret}@example.invalid`, TAVILY_API_KEY: secret });
    expect(load).toThrow(ConfigurationError);
    expect(load).toThrow("TELEGRAM_BOT_TOKEN");
    expect(load).toThrow("AI_API_URL");
    expect(load).not.toThrow(secret);
    try {
      load();
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(String(error)).not.toContain(validEnvironment.TELEGRAM_BOT_TOKEN);
    }
  });
});

test.each(["999", "86400001", "1000.5", "invalid"])("rejects unsafe manual pause %s", (value) => {
  expect(() => loadConfig({ ...validEnvironment, CONVERSATION_MANUAL_PAUSE_MS: value })).toThrow(ConfigurationError);
});

test.each(["http://localhost:8080/v1", "https://127.0.0.1:8443", "HTTP://[::1]:9000", "  hTtPs://example.invalid/path?q=1#hash  ", "https://host.invalid\\folder", "https:////localhost:1234"])(
  "preserves the trimmed HTTP endpoint %s for both services",
  (url) => {
    const config = loadConfig({ ...validEnvironment, AI_API_URL: url, STT_API_URL: url });
    expect(config.ai.apiUrl).toBe(url.trim());
    expect(config.stt.apiUrl).toBe(url.trim());
  },
);

test.each([
  "https:localhost",
  "http:/localhost",
  "http:\\\\localhost",
  "https:/\\localhost",
  "https://",
  "http://[::1",
  "https://example.invalid:65536",
  "file:///tmp/example",
  "ftp://localhost",
  "http://user@localhost",
  "https://:pass@localhost",
])("rejects invalid service endpoints and credentials in %s", (url) => {
  const load = () => loadConfig({ ...validEnvironment, AI_API_URL: url, STT_API_URL: url });
  expect(load).toThrow("Invalid or missing configuration parameters: AI_API_URL, STT_API_URL");
});

test("reports all independent configuration conflicts in the original order", () => {
  const env = { ...validEnvironment, TAVILY_ENABLED: "true", DEEPL_ENABLED: "true", CONVERSATION_MERGE_WINDOW_MS: "101", CONVERSATION_MERGE_MAX_WAIT_MS: "100" };
  expect(() => loadConfig(env)).toThrow("Invalid or missing configuration parameters: TAVILY_API_KEY, DEEPL_API_KEY, CONVERSATION_MERGE_MAX_WAIT_MS");
});
