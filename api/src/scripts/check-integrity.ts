// Usage: npm run check:integrity [-- <store dir>]
// Verifies the database and the PDF store agree (see integrity.ts). Prints counts and every problem;
// exits 1 when there is any. Pass a directory to check a restored copy of the store instead of STORE_DIR.
import path from "node:path";
import { pino } from "pino";
import { loadConfig, repoRoot } from "../config.js";
import { connectWithRetry } from "../db.js";
import { checkIntegrity } from "../integrity.js";

const cfg = loadConfig();
const storeDir = process.argv[2] ? path.resolve(repoRoot, process.argv[2]) : cfg.STORE_DIR;
const { client, db } = await connectWithRetry(
  cfg.MONGO_URI,
  cfg.MONGO_DB,
  pino({ level: "warn" }),
  3,
);
const r = await checkIntegrity(db, storeDir);
await client.close();

console.log(`Store: ${storeDir}`);
console.log(`Documents checked: ${r.checked}; statement rows: ${r.statementLines}`);
const sections: [string, string[]][] = [
  ["Record without its file", r.missing],
  ["Audit workbook without its file", r.missingAuditFiles],
  ["File changed (SHA-256 differs)", r.mismatched],
  ["File without a record", r.orphanFiles],
  ["Hash recorded more than once", r.duplicateHashes],
  ["Statement rows without a document", r.orphanLines],
];
for (const [label, list] of sections) {
  console.log(`${label}: ${list.length}`);
  for (const item of list) console.log(`  ${item}`);
}
console.log(r.problems ? `FAILED: ${r.problems} problems` : "OK: no problems");
process.exit(r.problems ? 1 : 0);
