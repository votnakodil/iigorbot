import { env, stderr, stdout } from "node:process";
import { ConfigurationError, loadConfig } from "./config/index.ts";
import { Storage } from "./storage/index.ts";
import { TelegramFailure, type TelegramTransport } from "./telegram/api.ts";
import { TelegramGateway } from "./telegram/index.ts";

export async function runApplication(
  options: {
    environment?: NodeJS.ProcessEnv;
    transportFactory?: (token: string) => TelegramTransport;
    signal?: AbortSignal;
    log?: (event: string) => void;
    error?: (event: string) => void;
  } = {},
) {
  const {
    environment = env,
    transportFactory,
    signal,
    log = (event) => stdout.write(`${event}\n`),
    error: report = (event) => stderr.write(`${event}\n`),
  } = options;
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(environment);
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    report(error.message);
    return 1;
  }
  let storage: Storage;
  try {
    storage = Storage.open(
      config.storage.sqlitePath,
      config.conversation.maxInteractions,
    );
  } catch {
    report("Unable to initialize or close SQLite storage");
    return 1;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  const shutdown = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let status = 0;
  try {
    log("iigorbot initialized");
    // Stage 02.1 intentionally has no live polling entry point.
    // A transport must be supplied explicitly by the caller.
    if (transportFactory)
      await new TelegramGateway({
        storage,
        transport: transportFactory(config.telegram.botToken),
        ownerId: config.telegram.ownerUserId,
        log,
      }).run(shutdown);
  } catch (error) {
    // The gateway emits only its own safe error codes.
    report(
      error instanceof TelegramFailure
        ? error.message
        : "Unable to run Telegram gateway",
    );
    status = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      storage.close();
    } catch {
      report("Unable to initialize or close SQLite storage");
      status = 1;
    }
  }
  return status;
}
