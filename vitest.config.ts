import "dotenv/config";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./test/global-setup.ts"],
    // Tests never touch the dev database: DATABASE_URL is redirected to the test DB
    env: {
      NODE_ENV: "test",
      // the app never uses Redis in tests (a REDIS_URL in .env must not leak in); the Redis tests use TEST_REDIS_URL
      REDIS_URL: "",
      // uploaded test videos go to a temporary folder, never to ./storage
      STORAGE_DIR: path.join(os.tmpdir(), "kw-test-storage"),
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/knowledgewave_test",
    },
    // DB-backed test files share one database, so run them one at a time
    fileParallelism: false,
  },
});
