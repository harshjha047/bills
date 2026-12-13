// Usage: npm run verify-store [-- <store dir>]
// Re-hashes every PDF listed in the database and compares it with the stored sha256.
// Pass a directory (e.g. backups/2026-12-13/store) to check a backup's copy instead of STORE_DIR.
import path from "node:path";
import { pino } from "pino";
import { verifyStore } from "../backup.js";
import { loadConfig, repoRoot } from "../config.js";
import { connectWithRetry } from "../db.js";

const cfg = loadConfig();
const storeDir = process.argv[2] ? path.resolve(repoRoot, process.argv[2]) : cfg.STORE_DIR;
const { client, db } = await connectWithRetry(
  cfg.MONGO_URI,
  cfg.MONGO_DB,
  pino({ level: "warn" }),
  3,
);
const { checked, missing, mismatched } = await verifyStore(db, storeDir);
await client.close();

console.log(
  `${storeDir}: checked ${checked}, missing ${missing.length}, mismatched ${mismatched.length}`,
);
for (const f of missing) console.log(`  missing:    ${f}`);
for (const f of mismatched) console.log(`  mismatched: ${f}`);
process.exit(missing.length || mismatched.length ? 1 : 0);
