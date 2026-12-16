// Usage: npm run report:parse-quality
// Writes reports/parse-quality.csv (per vendor) and reports/layout-groups.csv (non-ok files grouped by
// layout, biggest first: the templates to fix first), and prints a short summary.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pino } from "pino";
import { loadConfig, repoRoot } from "../config.js";
import { connectWithRetry } from "../db.js";
import { groupsCsv, parseQuality, qualityCsv } from "../quality.js";

const cfg = loadConfig();
const log = pino({ level: "warn" });
const { client, db } = await connectWithRetry(cfg.MONGO_URI, cfg.MONGO_DB, log, 3);
const q = await parseQuality(db);
await client.close();

const dir = path.join(repoRoot, "reports");
await mkdir(dir, { recursive: true });
await writeFile(path.join(dir, "parse-quality.csv"), qualityCsv(q));
await writeFile(path.join(dir, "layout-groups.csv"), groupsCsv(q.layoutGroups));

for (const v of q.byVendor) {
  const c = v.counts;
  console.log(
    `${v.vendor}: ${v.total} documents, ok ${c.ok ?? 0} (${v.okPct.toFixed(2)}%), needs_review ${c.needs_review ?? 0}, failed ${c.failed ?? 0}, pending ${c.pending ?? 0}`,
  );
  for (const [r, n] of v.reasons) console.log(`    ${n}x ${r}`);
}
console.log(`\nNon-ok layout groups: ${q.layoutGroups.length}`);
for (const g of q.layoutGroups.slice(0, 15))
  console.log(
    `  ${g.count}x ${g.vendor} [${g.signature}] e.g. ${g.example}: ${g.reasons.map(([r]) => r).join("; ")}`,
  );
console.log(`\nSaved ${path.join(dir, "parse-quality.csv")} and layout-groups.csv`);
