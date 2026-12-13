// Usage: npm run reparse [-- --status pending,needs_review,failed]
// Re-parses stored documents after a parser change (default: pending and needs_review) and reports
// how many changed status.
import { pino } from "pino";
import { loadConfig } from "../config.js";
import {
  PARSE_STATUSES,
  connectWithRetry,
  setupCollections,
  type DocumentRecord,
  type ParseStatus,
} from "../db.js";
import { createIngest, type IngestJob } from "../ingest.js";
import { buildFilter } from "../search.js";
import { seedVendors } from "../vendors.js";

const cfg = loadConfig();
const flag = process.argv.indexOf("--status");
const statuses = (flag > 0 ? (process.argv[flag + 1] ?? "") : "pending,needs_review").split(
  ",",
) as ParseStatus[];
if (!statuses.every((s) => PARSE_STATUSES.includes(s))) {
  console.error(`--status takes a comma-separated list of: ${PARSE_STATUSES.join(", ")}`);
  process.exit(1);
}

const log = pino({ level: "warn" });
const { client, db } = await connectWithRetry(cfg.MONGO_URI, cfg.MONGO_DB, log, 3);
await setupCollections(db);
await seedVendors(db);
const filter = buildFilter({ parseStatus: statuses });
const before = new Map(
  (
    await db
      .collection<DocumentRecord>("documents")
      .find(filter, { projection: { parseStatus: 1 } })
      .toArray()
  ).map((d) => [d._id!.toHexString(), d.parseStatus]),
);
const ingest = createIngest(db, cfg, log);
const job = await ingest.createReparseJob(filter, "reparse (CLI)");
if (!job) {
  console.log(`No documents with status ${statuses.join(" or ")}.`);
} else {
  console.log(`Re-parsing ${job.total} documents…`);
  await ingest.idle();
  const done = (await db.collection<IngestJob>("ingestJobs").findOne({ _id: job.id }))!;
  const changed = done.files.filter(
    (f) => before.get(f.documentId!.toHexString()) !== f.parseStatus,
  );
  const c = done.counts;
  console.log(
    `Done: ${c.ok} ok, ${c.needs_review} need review, ${c.failed} failed. ${changed.length} changed status.`,
  );
  for (const f of changed)
    console.log(`  ${before.get(f.documentId!.toHexString())} -> ${f.parseStatus}: ${f.name}`);
  for (const f of done.files.filter((x) => x.parseStatus !== "ok")) {
    console.log(`  still ${f.parseStatus}: ${f.name}: ${(f.reasons ?? []).join("; ")}`);
  }
}
await client.close();
