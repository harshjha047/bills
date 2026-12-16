import { readdir } from "node:fs/promises";
import path from "node:path";
import type { Db, ObjectId } from "mongodb";
import { verifyStore } from "./backup.js";
import type { DocumentRecord, StatementLineRecord } from "./db.js";

/** Folders under STORE_DIR that hold work in progress, not stored PDFs. */
const WORK_DIRS = new Set(["tmp", "ingest"]);

/**
 * Checks the database and the PDF store agree: each record's file exists with its SHA-256, every stored
 * file has a record, no hash is recorded twice, and every statement row points to a document.
 */
export async function checkIntegrity(db: Db, storeDir: string) {
  const docs = db.collection<DocumentRecord>("documents");
  const { checked, missing, mismatched } = await verifyStore(db, storeDir);

  const known = new Set(
    (await docs.find({}, { projection: { filePath: 1 } }).toArray()).map((d) => d.filePath),
  );
  // Audit workbooks share the store; they are known files, and one that is gone is a problem too.
  const auditFiles = (await db
    .collection<{ file?: { filePath?: string } }>("auditRuns")
    .distinct("file.filePath")) as string[];
  const existingFiles = new Set<string>();
  const entries = await readdir(storeDir, { recursive: true, withFileTypes: true }).catch(() => []);
  const orphanFiles = entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(storeDir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((rel) => {
      existingFiles.add(rel);
      return !WORK_DIRS.has(rel.split("/")[0]!) && !known.has(rel) && !auditFiles.includes(rel);
    })
    .sort();
  const missingAuditFiles = auditFiles.filter((f) => !existingFiles.has(f)).sort();

  const duplicateHashes = (
    await docs
      .aggregate<{ _id: string; n: number }>([
        { $group: { _id: "$sha256", n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ])
      .toArray()
  ).map((d) => `${d._id} (${d.n} records)`);

  const lines = db.collection<StatementLineRecord>("statementLines");
  const lineDocIds = (await lines.distinct("documentId")) as ObjectId[];
  const existing = new Set(
    (await docs.find({ _id: { $in: lineDocIds } }, { projection: { _id: 1 } }).toArray()).map((d) =>
      String(d._id),
    ),
  );
  const orphanLines: string[] = [];
  for (const id of lineDocIds.filter((i) => !existing.has(String(i))))
    orphanLines.push(
      `${await lines.countDocuments({ documentId: id })} rows of missing document ${String(id)}`,
    );

  const problems =
    missing.length +
    missingAuditFiles.length +
    mismatched.length +
    orphanFiles.length +
    duplicateHashes.length +
    orphanLines.length;
  return {
    checked,
    missing,
    missingAuditFiles,
    mismatched,
    orphanFiles,
    duplicateHashes,
    orphanLines,
    statementLines: await lines.estimatedDocumentCount(),
    problems,
  };
}
