import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import path from "node:path";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DocumentRecord } from "../src/db.js";
import { importFolder } from "../src/folder-import.js";
import { checkIntegrity } from "../src/integrity.js";
import { receive, storePdf } from "../src/store.js";
import {
  layoutSignature,
  parseQuality,
  reasonKind,
  toCsv,
  verificationSample,
} from "../src/quality.js";
import { makePdf, makeZip, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let root: string;
const opts = { concurrency: 2, progressEvery: 1000 };

beforeAll(async () => {
  t = await startTestApp();
  root = mkdtempSync(path.join(tmpdir(), "bills-folder-"));
  mkdirSync(path.join(root, "sub"));
  writeFileSync(path.join(root, "a.pdf"), makePdf("first bill"));
  writeFileSync(path.join(root, "sub", "copy-of-a.PDF"), makePdf("first bill"));
  writeFileSync(path.join(root, "sub", "b.pdf"), makePdf("second bill"));
  writeFileSync(path.join(root, "notes.txt"), "not a bill");
  writeFileSync(path.join(root, "fake.pdf"), "this is not a pdf");
  writeFileSync(
    path.join(root, "batch.zip"),
    await makeZip([
      ["c.pdf", makePdf("third bill")],
      ["readme.txt", Buffer.from("hi")],
    ]),
  );
  const inner = await makeZip([["d.pdf", makePdf("fourth bill")]]);
  writeFileSync(path.join(root, "outer.zip"), await makeZip([["inner.zip", inner]]));
});
afterAll(async () => {
  await t.close();
  rmSync(root, { recursive: true, force: true });
});

describe("importFolder", () => {
  it("imports PDFs from subfolders, ZIPs and ZIPs in ZIPs, and lists duplicates, ignored and rejected files", async () => {
    const s = await importFolder(t.db, t.cfg, root, opts);
    expect(s.seen).toBe(8);
    expect(s.counts).toEqual({ stored: 4, duplicate: 1, ignored: 2, rejected: 1 });
    expect(s.notOk.map((n) => n.path)).toContain("outer.zip!inner.zip!d.pdf");
    expect(s.ignored).toEqual(["batch.zip!readme.txt", "notes.txt"]);
    expect(s.rejected).toEqual([{ path: "fake.pdf", reasons: ["Not a PDF file"] }]);
    expect(s.documents).toBe(4);
    // Blank-vendor test PDFs go to review with a reason, never silently.
    expect(s.byStatus).toEqual({ needs_review: 4 });
    expect(s.notOk.every((n) => n.reasons.join() === "unknown vendor")).toBe(true);
  });

  it("is resumable: a rerun stores nothing new and parses files left pending", async () => {
    const docs = t.db.collection<DocumentRecord>("documents");
    await docs.updateOne({ originalName: "b.pdf" }, { $set: { parseStatus: "pending" } });
    const s = await importFolder(t.db, t.cfg, root, opts);
    expect(s.counts).toEqual({ stored: 0, duplicate: 5, ignored: 2, rejected: 1 });
    expect((await docs.findOne({ originalName: "b.pdf" }))?.parseStatus).toBe("needs_review");
    expect(await docs.countDocuments()).toBe(4);
  });

  it("stores a PDF whose identical file is already in the store and open (Windows refuses that rename)", async () => {
    const docs = t.db.collection<DocumentRecord>("documents");
    const doc = (await docs.findOne({ originalName: "a.pdf" }))!;
    const handle = await open(path.join(t.cfg.STORE_DIR, doc.filePath), "r");
    try {
      await docs.deleteOne({ _id: doc._id });
      const r = await receive(
        Readable.from([makePdf("first bill")]),
        path.join(t.cfg.STORE_DIR, "tmp"),
      );
      const { status, doc: again } = await storePdf(t.db, t.cfg, r, "a.pdf");
      expect(status).toBe("stored");
      await docs.updateOne({ _id: again._id }, { $set: { parseStatus: "needs_review" } });
      await rm(r.tmp, { force: true });
    } finally {
      await handle.close();
    }
  });
});

describe("parse-quality report", () => {
  it("gives bills of one template the same layout signature, whatever their numbers", () => {
    const a = layoutSignature("TAX INVOICE\nBill No 12345 dated 01-04-2025\nTotal 1,234.00");
    const b = layoutSignature("TAX INVOICE\nBill No 99 dated 31-03-2026\nTotal 7.50");
    const c = layoutSignature("CREDIT NOTE\nNote No 12345\nTotal 1,234.00");
    expect(a.signature).toBe(b.signature);
    expect(c.signature).not.toBe(a.signature);
    expect(reasonKind("Row 12: balance should be 1,234.50")).toBe("Row #: balance should be #");
  });

  it("groups non-ok documents by vendor and layout, biggest group first", async () => {
    const docs = t.db.collection<DocumentRecord>("documents");
    const base = {
      filePath: "x",
      sizeBytes: 1,
      uploadedAt: new Date(),
      vendorId: null,
      docType: null,
    };
    await docs.insertMany([
      {
        ...base,
        sha256: "1".repeat(64),
        originalName: "n1.pdf",
        vendor: "Acme",
        parseStatus: "needs_review",
        parseErrors: ["Missing total amount on page 1"],
        rawText: "ACME LTD\nInvoice 1\nNew layout",
      },
      {
        ...base,
        sha256: "2".repeat(64),
        originalName: "n2.pdf",
        vendor: "Acme",
        parseStatus: "needs_review",
        parseErrors: ["Missing total amount on page 1"],
        rawText: "ACME LTD\nInvoice 2\nNew layout",
      },
      {
        ...base,
        sha256: "3".repeat(64),
        originalName: "o1.pdf",
        vendor: "Acme",
        parseStatus: "ok",
        rawText: "ACME LTD\nInvoice 3",
      },
    ]);
    const q = await parseQuality(t.db);
    const acme = q.byVendor.find((v) => v.vendor === "Acme")!;
    expect(acme.counts).toEqual({ needs_review: 2, ok: 1 });
    expect(acme.reasons).toEqual([["Missing total amount on page #", 2]]);
    expect(q.layoutGroups[0]).toMatchObject({ vendor: "Acme", count: 2, example: "n1.pdf" });
    await docs.deleteMany({ vendor: "Acme" });
  });

  it("writes a verification sample without raw text, and CSV that Excel cannot execute", async () => {
    const docs = t.db.collection<DocumentRecord>("documents");
    await docs.insertOne({
      sha256: "4".repeat(64),
      filePath: "x",
      originalName: "s.pdf",
      sizeBytes: 1,
      uploadedAt: new Date(),
      vendorId: null,
      docType: "invoice",
      vendor: "Acme",
      parseStatus: "ok",
      total: 123456,
      rawText: "SECRET TEXT",
    });
    const { csv, rows } = await verificationSample(t.db, 30);
    expect(rows).toBe(1);
    expect(csv).toContain("1234.56");
    expect(csv).not.toContain("SECRET TEXT");
    expect(toCsv([["=cmd()", "-5.00", 'a "b"']])).toBe(`'=cmd(),-5.00,"a ""b"""\r\n`);
    await docs.deleteMany({ vendor: "Acme" });
  });
});

describe("checkIntegrity", () => {
  it("passes on a consistent store, then finds a missing file, a changed file, an orphan file and orphan rows", async () => {
    mkdirSync(path.join(t.cfg.STORE_DIR, "ab"), { recursive: true });
    writeFileSync(path.join(t.cfg.STORE_DIR, "ab", "audit.xlsx"), "workbook");
    await t.db
      .collection("auditRuns")
      .insertMany([
        { file: { filePath: "ab/audit.xlsx" } },
        { file: { filePath: "ab/gone.xlsx" } },
      ]);
    const before = await checkIntegrity(t.db, t.cfg.STORE_DIR);
    expect(before.orphanFiles).toEqual([]); // an audit workbook is a known file
    expect(before.missingAuditFiles).toEqual(["ab/gone.xlsx"]);
    await t.db.collection("auditRuns").deleteOne({ "file.filePath": "ab/gone.xlsx" });
    expect((await checkIntegrity(t.db, t.cfg.STORE_DIR)).problems).toBe(0);
    const docs = await t.db
      .collection<DocumentRecord>("documents")
      .find()
      .sort({ originalName: 1 })
      .toArray();
    const [a, b] = docs as [DocumentRecord, DocumentRecord];
    unlinkSync(path.join(t.cfg.STORE_DIR, a.filePath));
    appendFileSync(path.join(t.cfg.STORE_DIR, b.filePath), "tampered");
    mkdirSync(path.join(t.cfg.STORE_DIR, "zz"), { recursive: true });
    writeFileSync(path.join(t.cfg.STORE_DIR, "zz", "stray.pdf"), "x");
    await t.db.collection("statementLines").insertOne({ documentId: new ObjectId(), lineNo: 1 });

    const r = await checkIntegrity(t.db, t.cfg.STORE_DIR);
    expect(r.missing).toEqual([a.filePath]);
    expect(r.mismatched).toEqual([b.filePath]);
    expect(r.orphanFiles).toEqual(["zz/stray.pdf"]);
    expect(r.orphanLines).toHaveLength(1);
    expect(r.problems).toBe(4);
  });
});
