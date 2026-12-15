import { env, stderr, stdout } from "node:process";
import { ConfigurationError, loadConfig } from "./config/index.ts";
import { Storage } from "./storage/index.ts";

try {
  const config = loadConfig(env);
  try {
    const storage = Storage.open(
      config.storage.sqlitePath,
      config.conversation.maxInteractions,
    );
    try {
      stdout.write("iigorbot initialized\n");
    } finally {
      storage.close();
    }
  } catch {
    stderr.write("Unable to initialize or close SQLite storage\n");
    process.exitCode = 1;
  }
} catch (error) {
  if (!(error instanceof ConfigurationError)) {
    throw error;
  }

  stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
