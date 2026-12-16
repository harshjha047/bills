import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MongoServerError, type Db, type ObjectId } from "mongodb";
import { analyzePdf } from "./analyze.js";
import type { Config } from "./config.js";
import type { DocumentRecord, ParseStatus, StatementLineRecord } from "./db.js";
import { findVendorId } from "./vendors.js";

const PDF_MAGIC = Buffer.from("%PDF-");
const ZIP_MAGIC = Buffer.from("PK\x03\x04", "latin1");

export interface Received {
  tmp: string;
  sha256: string;
  sizeBytes: number;
  head: Buffer;
}

export const isPdf = (r: Received) => r.head.subarray(0, 5).equals(PDF_MAGIC);
export const isZip = (r: Received) => r.head.subarray(0, 4).equals(ZIP_MAGIC);

/** Streams to a temp file in tmpDir, hashing as it goes. The caller removes `tmp`. */
export async function receive(stream: Readable, tmpDir: string): Promise<Received> {
  await mkdir(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${randomUUID()}.part`);
  const hash = createHash("sha256");
  let head = Buffer.alloc(0);
  let sizeBytes = 0;
  try {
    await pipeline(
      stream,
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          hash.update(chunk);
          sizeBytes += chunk.length;
          if (head.length < 8) head = Buffer.concat([head, chunk]).subarray(0, 8);
          cb(null, chunk);
        },
      }),
      createWriteStream(tmp, { flags: "wx" }),
    );
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return { tmp, sha256: hash.digest("hex"), sizeBytes, head };
}

type Existing = Pick<DocumentRecord, "parseStatus" | "ingestJobId"> & { _id: ObjectId };

/** Moves a received PDF into the content-addressed store and creates its record, unless the hash exists. */
export async function storePdf(
  db: Db,
  cfg: Config,
  r: Received,
  originalName: string,
  ingestJobId: ObjectId | null = null,
): Promise<{ status: "stored" | "duplicate"; doc: Existing }> {
  const docs = db.collection<DocumentRecord>("documents");
  const projection = { _id: 1, parseStatus: 1, ingestJobId: 1 } as const;
  const existing = () => docs.findOne<Existing>({ sha256: r.sha256 }, { projection });

  const dup = await existing();
  if (dup) return { status: "duplicate", doc: dup };

  const filePath = `${r.sha256.slice(0, 2)}/${r.sha256}.pdf`;
  const abs = path.join(cfg.STORE_DIR, filePath);
  await mkdir(path.dirname(abs), { recursive: true });
  try {
    await rename(r.tmp, abs); // content-addressed: replacing an identical file is harmless
  } catch (err) {
    // Windows refuses to replace a file that is open (the same PDF arriving twice at once and being
    // parsed). The file there has this hash, so it already holds these bytes: keep it.
    const code = (err as NodeJS.ErrnoException).code;
    if (!((code === "EPERM" || code === "EACCES") && (await stat(abs).catch(() => null))))
      throw err;
  }
  const record: DocumentRecord = {
    sha256: r.sha256,
    filePath,
    originalName,
    sizeBytes: r.sizeBytes,
    uploadedAt: new Date(),
    vendorId: null,
    docType: null,
    parseStatus: "pending",
    ingestJobId,
  };
  try {
    const { insertedId } = await docs.insertOne(record);
    return { status: "stored", doc: { _id: insertedId, parseStatus: "pending", ingestJobId } };
  } catch (err) {
    // Same file stored concurrently: the unique index decided who won.
    const winner = err instanceof MongoServerError && err.code === 11000 && (await existing());
    if (winner) return { status: "duplicate", doc: winner };
    throw err;
  }
}

/**
 * Reads a stored PDF, parses it and saves the outcome on its record (and, for a statement, its rows in
 * `statementLines`). Never throws for bad PDFs. The first extracted text is kept: rawText is never replaced.
 */
export async function parseAndSave(db: Db, cfg: Config, id: ObjectId) {
  const docs = db.collection<DocumentRecord>("documents");
  const doc = await docs.findOne(
    { _id: id },
    { projection: { filePath: 1, originalName: 1, rawText: 1 } },
  );
  if (!doc) throw new Error(`Document ${id.toHexString()} not found`);

  const a = await analyzePdf(
    new Uint8Array(await readFile(path.join(cfg.STORE_DIR, doc.filePath))),
    doc.originalName,
  );
  const p = a.parsed;
  const vendorId = p ? await findVendorId(db, p.vendor) : null;
  const notListed = p && !vendorId;
  const parseErrors = notListed
    ? [...a.parseErrors, `Vendor "${p.vendor}" is not in the vendor list`]
    : a.parseErrors;
  const parseStatus: ParseStatus =
    a.parseStatus === "ok" && notListed ? "needs_review" : a.parseStatus;
  const st = p?.statement;

  await docs.updateOne(
    { _id: id },
    {
      $set: {
        parseStatus,
        parseErrors,
        reviewReason: notListed && !a.reviewReason ? "other" : a.reviewReason,
        manuallyVerified: false,
        warnings: p?.warnings ?? [],
        ...(doc.rawText ? {} : { rawText: a.rawText }),
        parsedAt: new Date(),
        vendorId,
        vendor: p?.vendor ?? null,
        docType: p?.docType ?? null,
        invoiceNo: p?.invoiceNo ?? null,
        invoiceDate: p?.invoiceDate ?? null,
        dueDate: p?.dueDate ?? null,
        taxable: p?.taxable ?? null,
        cgst: p?.cgst ?? null,
        sgst: p?.sgst ?? null,
        igst: p?.igst ?? null,
        totalTax: p?.totalTax ?? null,
        total: p?.total ?? null,
        customerGstin: p?.customerGstin ?? null,
        vendorGstin: p?.vendorGstin ?? null,
        placeOfSupply: p?.placeOfSupply ?? null,
        bankRef: p?.bankRef ?? null,
        lineItems: p?.lineItems ?? [],
        periodFrom: st?.periodFrom ?? null,
        periodTo: st?.periodTo ?? null,
        openingBalance: st?.openingBalance ?? null,
        invoicedAmount: st?.invoicedAmount ?? null,
        amountPaid: st?.amountPaid ?? null,
        balanceDue: st?.balanceDue ?? null,
      },
    },
  );

  // A statement's rows are replaced as a whole, so a re-parse never leaves stale rows behind.
  const lines = db.collection<StatementLineRecord>("statementLines");
  await lines.deleteMany({ documentId: id });
  if (st?.lines.length)
    await lines.insertMany(st.lines.map((l) => ({ ...l, documentId: id, vendorId })));
  return { parseStatus, parseErrors };
}
