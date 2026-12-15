import { env, stderr, stdout } from "node:process";
import { ConfigurationError, loadConfig } from "./config/index.ts";

try {
  loadConfig(env);
  stdout.write("iigorbot initialized\n");
} catch (error) {
  if (!(error instanceof ConfigurationError)) {
    throw error;
  }

  stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
