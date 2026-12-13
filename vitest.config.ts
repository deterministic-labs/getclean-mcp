import { defineConfig } from "vitest/config";

// The workers run with --expose-gc, so that a test can ask whether something of a call is still kept after its end.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, execArgv: ["--expose-gc"] } });
