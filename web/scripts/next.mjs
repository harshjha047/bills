// Runs the Next.js CLI with the repo-root .env loaded, so PORT and the API_* values come from it.
// (`node --env-file` doesn't work here: Next copies it into NODE_OPTIONS for its workers, which Node rejects.)
try {
  process.loadEnvFile(new URL("../../.env", import.meta.url));
} catch (err) {
  if (err.code !== "ENOENT") throw err;
}
await import("next/dist/bin/next");
