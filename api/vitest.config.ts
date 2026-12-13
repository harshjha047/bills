import { defineConfig } from "vitest/config";

// hookTimeout is long because mongodb-memory-server downloads a mongod binary on first run.
// Tests run in India's time zone, where the app runs, so any date shift would show up.
export default defineConfig({
  test: { hookTimeout: 180_000, testTimeout: 60_000, env: { TZ: "Asia/Kolkata" } },
});
