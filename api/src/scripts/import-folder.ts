// Usage: npm run import:folder -- <folder>
// Imports every PDF under <folder> (subfolders and ZIPs included). Safe to rerun: stored files are skipped
// by hash. Point it at one vendor folder for a batch, or at the top folder for everything.
// Writes reports/import-<time>.{txt,json}. INGEST_CONCURRENCY and IMPORT_PROGRESS_EVERY tune it.
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pino } from "pino";
import { loadConfig, repoRoot } from "../config.js";
import { connectWithRetry, setupCollections } from "../db.js";
import { formatSummary, importFolder } from "../folder-import.js";
import { seedVendors } from "../vendors.js";

const folder = process.argv[2];
if (!folder || !(await stat(folder).catch(() => null))?.isDirectory()) {
  console.error("Usage: npm run import:folder -- <folder>");
  process.exit(1);
}
const cfg = loadConfig();
const every = Number(process.env.IMPORT_PROGRESS_EVERY) || 100;
const log = pino({ level: "warn" });
const { client, db } = await connectWithRetry(cfg.MONGO_URI, cfg.MONGO_DB, log, 3);
await setupCollections(db);
await seedVendors(db);

console.log(`Importing ${path.resolve(folder)} with ${cfg.INGEST_CONCURRENCY} at a time…`);
const summary = await importFolder(db, cfg, path.resolve(folder), {
  concurrency: cfg.INGEST_CONCURRENCY,
  progressEvery: every,
  onProgress: (line) => console.log(line),
});
await client.close();

const text = formatSummary(summary);
const dir = path.join(repoRoot, "reports");
const base = path.join(dir, `import-${summary.startedAt.replace(/[:.]/g, "-")}`);
await mkdir(dir, { recursive: true });
await writeFile(`${base}.json`, JSON.stringify(summary, null, 2));
await writeFile(`${base}.txt`, text);
console.log(`\n${text}\n\nSaved ${base}.txt and .json`);
