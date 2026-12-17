import { defineConfig } from "vitest/config";

// Subprocesses run as black-box tests. Vitest 5 re-parses their TypeScript via Node’s experimental stripTypeScriptTypes API.
export default defineConfig({ test: { environment: "node", include: ["tests/**/*.test.ts"], coverage: { provider: "v8", include: ["src/**/*.ts"] } } });
