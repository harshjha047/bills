// Usage: npm run backup
// Writes BACKUP_DIR/YYYY-MM-DD/{mongo.archive.gz, store/} and keeps the newest BACKUP_KEEP days.
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { listBackups, mongoTool, pruneBackups, snapshotStore, today } from "../backup.js";
import { loadConfig } from "../config.js";

const cfg = loadConfig();
const name = today();
const final = path.join(cfg.BACKUP_DIR, name);
const work = `${final}.partial`;
const prevName = (await listBackups(cfg.BACKUP_DIR)).filter((n) => n !== name).at(-1);

await rm(work, { recursive: true, force: true });
await mkdir(work, { recursive: true });

console.log(`Dumping database "${cfg.MONGO_DB}"…`);
await mongoTool("mongodump", { stdout: createWriteStream(path.join(work, "mongo.archive.gz")) });

console.log(`Copying PDF store from ${cfg.STORE_DIR}…`);
const prevStore = prevName ? path.join(cfg.BACKUP_DIR, prevName, "store") : undefined;
const { copied, linked } = await snapshotStore(cfg.STORE_DIR, path.join(work, "store"), prevStore);

// Only a finished backup gets its final name, so a crash never leaves a half backup that looks complete.
await rm(final, { recursive: true, force: true });
await rename(work, final);
const removed = await pruneBackups(cfg.BACKUP_DIR, cfg.BACKUP_KEEP);

console.log(
  `Backup written to ${final} (${copied} files copied, ${linked} hard-linked from ${prevName ?? "-"}).`,
);
if (removed.length) console.log(`Removed old backups: ${removed.join(", ")}`);
