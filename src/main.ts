import { existsSync } from "node:fs";
import { runApplication } from "./application.ts";

if (import.meta.main && existsSync(".env")) {
  process.loadEnvFile(".env");
}

process.exitCode = await runApplication();
