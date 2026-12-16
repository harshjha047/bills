// Usage: npm run report:verification-sample [-- <n>]
// Picks n random ok documents per vendor (default 30) and writes their extracted fields, without raw text,
// to reports/verification-sample.csv, for a person to compare with the PDFs.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pino } from "pino";
import { loadConfig, repoRoot } from "../config.js";
import { connectWithRetry } from "../db.js";
import { verificationSample } from "../quality.js";

const n = Number(process.argv[2] ?? 30);
if (!Number.isInteger(n) || n < 1) {
  console.error(
    "Usage: npm run report:verification-sample [-- <n>]  (n is a whole number, default 30)",
  );
  process.exit(1);
}
const cfg = loadConfig();
const { client, db } = await connectWithRetry(
  cfg.MONGO_URI,
  cfg.MONGO_DB,
  pino({ level: "warn" }),
  3,
);
const { csv, rows, vendors } = await verificationSample(db, n);
await client.close();
const file = path.join(repoRoot, "reports", "verification-sample.csv");
await mkdir(path.dirname(file), { recursive: true });
await writeFile(file, csv);
console.log(
  `${rows} documents from ${vendors.length} vendors (up to ${n} each) written to ${file}`,
);
