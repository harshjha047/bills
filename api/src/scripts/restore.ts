// Usage: npm run restore -- <YYYY-MM-DD> --yes
// Replaces the database contents with the backup's dump, copies its PDFs into STORE_DIR, then verifies hashes.
import { createReadStream } from "node:fs";
import { access, cp } from "node:fs/promises";
import path from "node:path";
import { pino } from "pino";
import { listBackups, mongoTool, verifyStore } from "../backup.js";
import { loadConfig } from "../config.js";
import { connectWithRetry } from "../db.js";

const cfg = loadConfig();
const name = process.argv[2];
const available = await listBackups(cfg.BACKUP_DIR);

if (!name || !available.includes(name)) {
  console.error(
    `Usage: npm run restore -- <backup> --yes\nAvailable in ${cfg.BACKUP_DIR}: ${available.join(", ") || "(none)"}`,
  );
  process.exit(1);
}
const dir = path.join(cfg.BACKUP_DIR, name);
const archive = path.join(dir, "mongo.archive.gz");
await access(archive);

if (!process.argv.includes("--yes")) {
  console.error(
    `This REPLACES all collections in database "${cfg.MONGO_DB}" with backup ${name}\n` +
      `and copies its PDFs into ${cfg.STORE_DIR}. Stop the app first, then re-run with --yes.`,
  );
  process.exit(1);
}

console.log(`Restoring database "${cfg.MONGO_DB}" from ${archive}…`);
await mongoTool("mongorestore", { stdin: createReadStream(archive) });

console.log(`Copying PDFs into ${cfg.STORE_DIR}…`);
await cp(path.join(dir, "store"), cfg.STORE_DIR, { recursive: true, force: true });

const { client, db } = await connectWithRetry(
  cfg.MONGO_URI,
  cfg.MONGO_DB,
  pino({ level: "warn" }),
  3,
);
const result = await verifyStore(db, cfg.STORE_DIR);
await client.close();
console.log(
  `Verified ${result.checked} files: ${result.missing.length} missing, ${result.mismatched.length} hash mismatches.`,
);
if (result.missing.length || result.mismatched.length) {
  console.error({ missing: result.missing, mismatched: result.mismatched });
  process.exit(1);
}
console.log("Restore complete. All hashes match.");
