import { setTimeout as sleep } from "node:timers/promises";
import { MongoClient, MongoServerError, type Db, type ObjectId } from "mongodb";
import type { Logger } from "pino";
import type { ReviewReason } from "./analyze.js";
import type { DocType, LineItem, StatementLine } from "./parsers/types.js";

export const PARSE_STATUSES = ["pending", "ok", "needs_review", "failed"] as const;
export type ParseStatus = (typeof PARSE_STATUSES)[number];

export interface DocumentRecord {
  _id?: ObjectId;
  sha256: string;
  filePath: string; // relative to STORE_DIR, so the store can be restored to another root
  originalName: string;
  sizeBytes: number;
  uploadedAt: Date;
  vendorId: ObjectId | null;
  docType: DocType | null;
  parseStatus: ParseStatus;
  ingestJobId?: ObjectId | null;
  // Set by parsing (Phase 2). Money in paise, dates "YYYY-MM-DD"; null when not found.
  vendor?: string | null;
  parseErrors?: string[];
  warnings?: string[];
  rawText?: string;
  parsedAt?: Date;
  invoiceNo?: string | null;
  invoiceDate?: string | null;
  dueDate?: string | null;
  taxable?: number | null;
  cgst?: number | null;
  sgst?: number | null;
  igst?: number | null;
  totalTax?: number | null;
  total?: number | null;
  customerGstin?: string | null;
  vendorGstin?: string | null;
  placeOfSupply?: string | null;
  bankRef?: string | null;
  lineItems?: LineItem[];
  // Phase 4: review queue and statements.
  reviewReason?: ReviewReason | null;
  manuallyVerified?: boolean;
  edits?: DocumentEdit[];
  periodFrom?: string | null;
  periodTo?: string | null;
  openingBalance?: number | null;
  invoicedAmount?: number | null;
  amountPaid?: number | null;
  balanceDue?: number | null;
}

/** One change made by a person (or a re-run of the parser), with the values before and after. */
export interface DocumentEdit {
  at: Date;
  action: "approve" | "reparse" | "assign_vendor";
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  note?: string;
}

export interface StatementLineRecord extends StatementLine {
  _id?: ObjectId;
  documentId: ObjectId;
  vendorId: ObjectId | null;
}

export interface UserRecord {
  _id?: ObjectId;
  username: string;
  passwordHash: string;
  failedLogins: number;
  lockedUntil: Date | null;
  createdAt: Date;
}

export interface SessionRecord {
  _id: string; // sha256 of the cookie token; the raw token is never stored
  userId: ObjectId;
  username: string;
  expiresAt: Date;
}

export async function connectWithRetry(uri: string, dbName: string, log: Logger, attempts = 10) {
  for (let attempt = 1; ; attempt++) {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    try {
      await client.connect();
      const db = client.db(dbName);
      await db.command({ ping: 1 });
      return { client, db };
    } catch (err) {
      await client.close().catch(() => undefined);
      if (attempt >= attempts) throw err;
      const waitMs = Math.min(1000 * 2 ** (attempt - 1), 30_000);
      log.warn({ err, attempt, waitMs }, "MongoDB connect failed, retrying");
      await sleep(waitMs);
    }
  }
}

const documentsValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["sha256", "filePath", "originalName", "sizeBytes", "uploadedAt", "parseStatus"],
    properties: {
      sha256: { bsonType: "string", pattern: "^[a-f0-9]{64}$" },
      filePath: { bsonType: "string" },
      originalName: { bsonType: "string" },
      sizeBytes: { bsonType: ["int", "long"], minimum: 0 },
      uploadedAt: { bsonType: "date" },
      vendorId: { bsonType: ["objectId", "null"] },
      docType: { bsonType: ["string", "null"] },
      parseStatus: { enum: [...PARSE_STATUSES] },
    },
  },
};

/** Idempotent: creates collections, the documents validator and all indexes. */
export async function setupCollections(db: Db) {
  const names = [
    "users",
    "sessions",
    "vendors",
    "documents",
    "auditRuns",
    "auditRows",
    "columnMappings",
    "ingestJobs",
    "statementLines",
  ];
  const existing = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name),
  );
  for (const name of names) if (!existing.has(name)) await db.createCollection(name);
  try {
    // Re-applied on every start so the validator always matches this code version.
    await db.command({ collMod: "documents", validator: documentsValidator });
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 13) {
      throw new Error(
        'The MongoDB app user may not update the documents validator. Grant it dbAdmin once (see README, "Upgrading from Phase 1").',
      );
    }
    throw err;
  }

  await Promise.all([
    db.collection("users").createIndex({ username: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("vendors").createIndexes([
      { key: { name: 1 }, unique: true },
      { key: { aliasKeys: 1 }, unique: true },
    ]),
    db.collection("documents").createIndexes([
      { key: { sha256: 1 }, unique: true },
      { key: { vendorId: 1, docType: 1 } },
      { key: { parseStatus: 1 } },
      { key: { uploadedAt: -1 } },
      // Search: every sortable column, plus the common "vendor, newest first" listing. Sorts add _id as a
      // tie-breaker, so each sort index ends in _id or MongoDB sorts the whole collection in memory.
      { key: { invoiceNo: 1 } },
      { key: { invoiceDate: -1, _id: -1 } },
      { key: { vendorId: 1, invoiceDate: -1 } },
      { key: { total: 1 } },
      { key: { taxable: 1 } },
      { key: { invoiceNo: 1, _id: 1 } },
      { key: { vendor: 1, _id: 1 } },
      { key: { total: 1, _id: 1 } },
      { key: { taxable: 1, _id: 1 } },
      { key: { uploadedAt: 1, _id: 1 } },
    ]),
    db.collection("ingestJobs").createIndex({ status: 1, createdAt: -1 }),
    db
      .collection("statementLines")
      .createIndexes([
        { key: { vendorId: 1, reference: 1 } },
        { key: { documentId: 1, lineNo: 1 } },
        { key: { vendorId: 1, number: 1 } },
      ]),
    db.collection("documents").createIndex({ reviewReason: 1, vendorId: 1 }),
    db.collection("auditRuns").createIndex({ createdAt: -1 }),
    db
      .collection("auditRows")
      .createIndexes([
        { key: { auditRunId: 1 } },
        { key: { documentId: 1 } },
        { key: { auditRunId: 1, rowNo: 1 } },
        { key: { auditRunId: 1, status: 1 } },
        { key: { auditRunId: 1, "issues.code": 1 } },
      ]),
    db
      .collection("columnMappings")
      .createIndexes([
        { key: { vendorId: 1 } },
        { key: { name: 1 }, unique: true },
        { key: { fingerprint: 1, updatedAt: -1 } },
      ]),
  ]);
}
