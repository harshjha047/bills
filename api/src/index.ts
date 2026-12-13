import { pino } from "pino";
import { ensureAdmin } from "./auth.js";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { connectWithRetry, setupCollections } from "./db.js";
import { createAuditRunner } from "./audit.js";
import { createIngest } from "./ingest.js";
import { seedVendors } from "./vendors.js";

const cfg = loadConfig();
const log = pino({ level: cfg.LOG_LEVEL });

const { client, db } = await connectWithRetry(cfg.MONGO_URI, cfg.MONGO_DB, log);
await setupCollections(db);
await ensureAdmin(db, cfg, log);
await seedVendors(db);
const ingest = createIngest(db, cfg, log);
const audits = createAuditRunner(db, cfg, log);

const server = createApp(db, cfg, log, ingest, audits).listen(cfg.API_PORT, cfg.API_HOST, () =>
  log.info({ host: cfg.API_HOST, port: cfg.API_PORT }, "API listening"),
);
await ingest.resumeAll();
await audits.resumeAll();

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "shutting down");
  const force = setTimeout(() => process.exit(1), 10_000).unref();
  server.close(async () => {
    await client.close();
    clearTimeout(force);
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
