import { z as zod } from "zod";
import * as defaults from "../constants.ts";

const nonEmpty = zod.string().trim().min(1);
const optionalKey = zod
  .string()
  .trim()
  .transform((value) => value || undefined)
  .optional();
const enabled = zod.stringbool({
  truthy: ["true"],
  falsy: ["false"],
  case: "sensitive",
});
const httpUrl = nonEmpty.pipe(zod.url({ protocol: /^https?$/ })).refine((value) => {
  const url = URL.parse(value);
  return url !== null && /^https?:\/\//i.test(value) && !url.username && !url.password;
});

function integer(min: number, max: number) {
  return zod.string().regex(/^\d+$/).transform(Number).pipe(zod.int().min(min).max(max));
}

const serviceTimeout = integer(1, 10 * defaults.MINUTE_MS).default(2 * defaults.MINUTE_MS);

const environmentSchema = zod
  .object({
    NODE_ENV: zod.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: zod.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),
    TELEGRAM_BOT_TOKEN: zod.string().regex(/^[1-9]\d*:[A-Za-z0-9_-]+$/),
    TELEGRAM_OWNER_USER_ID: zod.string().regex(/^[1-9]\d*$/),
    SQLITE_PATH: nonEmpty.default("./data/iigorbot.sqlite"),
    AI_API_URL: httpUrl,
    AI_MODEL_ID: nonEmpty,
    AI_CONTEXT_TOKENS: integer(1, 4096).default(4096),
    AI_TIMEOUT_MS: serviceTimeout,
    STT_API_URL: httpUrl,
    STT_MODEL_ID: nonEmpty,
    STT_TIMEOUT_MS: serviceTimeout,
    TAVILY_ENABLED: enabled.default(false),
    TAVILY_API_KEY: optionalKey,
    WIKIPEDIA_ENABLED: enabled.default(false),
    DEEPL_ENABLED: enabled.default(false),
    DEEPL_API_KEY: optionalKey,
    CONVERSATION_MAX_INTERACTIONS: integer(1, defaults.MAX_INTERACTIONS).default(defaults.MAX_INTERACTIONS),
    CONVERSATION_MANUAL_PAUSE_MS: integer(defaults.SECOND_MS, defaults.DAY_MS).default(defaults.DEFAULT_MANUAL_PAUSE_MS),
    CONVERSATION_MERGE_WINDOW_MS: integer(1, defaults.MINUTE_MS).default(defaults.MERGE_DEFAULTS.mergeWindowMs),
    CONVERSATION_MERGE_MAX_WAIT_MS: integer(1, defaults.MINUTE_MS).default(defaults.MERGE_DEFAULTS.mergeMaxWaitMs),
    CONVERSATION_REACTIONS_ENABLED: enabled.default(defaults.DEFAULT_REACTIONS_ENABLED),
    CONVERSATION_REACTION_PROBABILITY: zod
      .string()
      .regex(/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/)
      .transform(Number)
      .pipe(zod.number().min(0).max(1))
      .default(defaults.DEFAULT_REACTION_PROBABILITY),
    PROCESSOR_TIMEOUT_MS: integer(1, 10 * defaults.MINUTE_MS).default(defaults.PROCESSOR_TIMEOUT_MS),
    CONVERSATION_MAX_HEAVY_OPERATIONS: integer(1, 32).default(1),
  })
  .refine((env) => !env.TAVILY_ENABLED || !!env.TAVILY_API_KEY, {
    path: ["TAVILY_API_KEY"],
  })
  .refine((env) => !env.DEEPL_ENABLED || !!env.DEEPL_API_KEY, {
    path: ["DEEPL_API_KEY"],
  })
  .refine((env) => env.CONVERSATION_MERGE_MAX_WAIT_MS >= env.CONVERSATION_MERGE_WINDOW_MS, {
    path: ["CONVERSATION_MERGE_MAX_WAIT_MS"],
  })
  .transform((env) => ({
    application: {
      environment: env.NODE_ENV,
      logLevel: env.LOG_LEVEL,
    },
    telegram: {
      botToken: env.TELEGRAM_BOT_TOKEN,
      ownerUserId: env.TELEGRAM_OWNER_USER_ID,
    },
    storage: {
      sqlitePath: env.SQLITE_PATH,
    },
    ai: {
      apiUrl: env.AI_API_URL,
      modelId: env.AI_MODEL_ID,
      contextTokens: env.AI_CONTEXT_TOKENS,
      timeoutMs: env.AI_TIMEOUT_MS,
    },
    stt: {
      apiUrl: env.STT_API_URL,
      modelId: env.STT_MODEL_ID,
      timeoutMs: env.STT_TIMEOUT_MS,
    },
    tools: {
      tavily: { enabled: env.TAVILY_ENABLED, apiKey: env.TAVILY_API_KEY },
      wikipedia: { enabled: env.WIKIPEDIA_ENABLED },
      deepl: { enabled: env.DEEPL_ENABLED, apiKey: env.DEEPL_API_KEY },
    },
    conversation: {
      maxInteractions: env.CONVERSATION_MAX_INTERACTIONS,
      manualPauseMs: env.CONVERSATION_MANUAL_PAUSE_MS,
      mergeWindowMs: env.CONVERSATION_MERGE_WINDOW_MS,
      mergeMaxWaitMs: env.CONVERSATION_MERGE_MAX_WAIT_MS,
      reactionsEnabled: env.CONVERSATION_REACTIONS_ENABLED,
      reactionProbability: env.CONVERSATION_REACTION_PROBABILITY,
      processorTimeoutMs: env.PROCESSOR_TIMEOUT_MS,
      maxHeavyOperations: env.CONVERSATION_MAX_HEAVY_OPERATIONS,
    },
  }));

export type AppConfig = zod.infer<typeof environmentSchema>;

export class ConfigurationError extends Error {
  constructor(parameters: string[]) {
    super(`Invalid or missing configuration parameters: ${parameters.join(", ")}`);
    this.name = "ConfigurationError";
  }
}

export function loadConfig(environment: NodeJS.ProcessEnv): AppConfig {
  const result = environmentSchema.safeParse(environment);

  if (!result.success) {
    const parameters = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
    throw new ConfigurationError(parameters);
  }

  return result.data;
}
