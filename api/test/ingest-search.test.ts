import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { ObjectId, type Db } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DocumentRecord } from "../src/db.js";
import type { IngestJob } from "../src/ingest.js";
import { receive, storePdf } from "../src/store.js";
import { findVendorId, seedVendors } from "../src/vendors.js";
import {
  binary,
  fixture,
  hasFixtures,
  makePdf,
  makeZip,
  readZip,
  startTestApp,
  type TestApp,
} from "./helpers.js";

let t: TestApp;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const docs = (db: Db) => db.collection<DocumentRecord>("documents");
const upload = (name: string, data: Buffer) =>
  request(t.app).post("/api/documents/upload").set("Cookie", t.cookie).attach("files", data, name);
const getJob = async (id: string) =>
  (await request(t.app).get(`/api/ingest-jobs/${id}`).set("Cookie", t.cookie)).body as IngestJob;

beforeAll(async () => {
  t = await startTestApp({ ZIP_MAX_FILES: "8", ZIP_MAX_EXPANDED_MB: "5", INGEST_CONCURRENCY: "2" });
});
afterAll(() => t?.close());

describe("vendors", () => {
  it("seeds each vendor once, matching aliases case-insensitively with spaces trimmed", async () => {
    await seedVendors(t.db); // a second start must not duplicate anything
    const all = await t.db.collection("vendors").find().sort({ name: 1 }).toArray();
    expect(all.map((v) => [v.name, v.hasParser, v.tdsRate])).toEqual([
      ["Bharti Airtel Ltd", true, 0.02],
      ["Ctrl S Datacenters Limited", true, 0.02],
      ["Extreme Infocom Pvt. Ltd.", true, 0.02],
      ["Pioneer Elabs Limited", true, 0.02],
    ]);
    expect(all.map((v) => v.matchSource)).toEqual([
      "document",
      "document",
      "statement",
      "document",
    ]);
    expect(all[0]!.aliases).toEqual([
      "Bharti Airtel Ltd",
      "BHARTI AIRTEL LTD",
      "Bharti Airtel Ltd ",
    ]);
    const id = all[0]!._id;
    for (const spelling of [
      "BHARTI AIRTEL LTD",
      "Bharti Airtel Ltd",
      "Bharti Airtel Ltd ",
      "  bharti  airtel ltd",
    ]) {
      expect(await findVendorId(t.db, spelling)).toEqual(id);
    }
    expect(await findVendorId(t.db, "PIONEER ELABS LIMITED")).toEqual(all[3]!._id);
    expect(await findVendorId(t.db, "Extreme IX")).toEqual(all[2]!._id);
    expect(await findVendorId(t.db, "CtrlS")).toEqual(all[1]!._id);
    expect(await findVendorId(t.db, "Airtel Payments Bank")).toBeNull();
    const res = await request(t.app).get("/api/vendors").set("Cookie", t.cookie);
    expect(res.body.items[0]).toMatchObject({
      _id: id.toHexString(),
      name: "Bharti Airtel Ltd",
      hasParser: true,
      tdsRate: 0.02,
    });
  });
});

describe("uploading single PDFs parses them", () => {
  it("stores an unknown vendor's PDF as needs_review: unknown vendor", async () => {
    const res = await upload("other.pdf", makePdf("Invoice from Another Telecom"));
    expect(res.body.results[0]).toMatchObject({
      status: "stored",
      parseStatus: "needs_review",
      parseErrors: ["unknown vendor"],
    });
    const doc = await docs(t.db).findOne({ originalName: "other.pdf" });
    expect(doc).toMatchObject({
      parseStatus: "needs_review",
      parseErrors: ["unknown vendor"],
      vendorId: null,
    });
  });

  it("stores a PDF without a text layer as failed", async () => {
    const res = await upload("scan.pdf", makePdf(null));
    expect(res.body.results[0]).toMatchObject({ status: "stored", parseStatus: "failed" });
    expect(res.body.results[0].parseErrors[0]).toMatch(/no text layer/);
  });

  it.skipIf(!hasFixtures)("parses an Airtel bill on upload and links the vendor", async () => {
    const f = fixture("BBL212608B008417");
    const res = await upload(f.name, f.data);
    expect(res.body.results[0]).toMatchObject({
      status: "stored",
      parseStatus: "ok",
      parseErrors: [],
    });
    const doc = await docs(t.db).findOne({ invoiceNo: "BBL212608B008417" });
    expect(doc).toMatchObject({ vendor: "Bharti Airtel Ltd", docType: "invoice", total: 253818 });
    expect(doc!.vendorId).toEqual(await findVendorId(t.db, "Bharti Airtel Ltd"));
    expect(doc!.rawText).toContain("BBL212608B008417");

    const detail = await request(t.app).get(`/api/documents/${doc!._id}`).set("Cookie", t.cookie);
    expect(detail.body).toMatchObject({ invoiceNo: "BBL212608B008417", total: 253818 });
    expect(detail.body.rawText).toBeUndefined();
  });
});

describe("ZIP import job", () => {
  async function runZip(entries: [string, Buffer][], name = "bills.zip") {
    const res = await upload(name, await makeZip(entries));
    expect(res.body.results[0]).toMatchObject({ name, status: "job" });
    await t.ingest.idle();
    return getJob(res.body.results[0].jobId as string);
  }

  it.skipIf(!hasFixtures)("imports every file and reports each one, skipping none", async () => {
    const a = fixture("BBL232608B010279");
    const b = fixture("BBL272608C009451");
    const job = await runZip([
      [`aug/${a.name}`, a.data],
      [`aug/${b.name}`, b.data],
      ["aug/copy-of-a.pdf", a.data], // same content inside the same ZIP
      ["aug/readme.txt", Buffer.from("not a bill")],
      ["aug/other.pdf", makePdf("Some other company invoice")],
    ]);
    expect(job.status).toBe("done");
    expect(job.total).toBe(5);
    expect(job.counts).toMatchObject({
      stored: 3,
      duplicate: 1,
      rejected: 1,
      ok: 2,
      needs_review: 1,
      failed: 0,
    });
    expect(job.files.map((f) => [f.name, f.status, f.parseStatus ?? null])).toEqual([
      [`aug/${a.name}`, "stored", "ok"],
      [`aug/${b.name}`, "stored", "ok"],
      ["aug/copy-of-a.pdf", "duplicate", "ok"],
      ["aug/readme.txt", "rejected", null],
      ["aug/other.pdf", "stored", "needs_review"],
    ]);
    expect(job.files[3]!.reasons).toEqual(["Not a PDF file"]);
    expect(job.files[4]!.reasons).toEqual(["unknown vendor"]);
    // Stored under its own name, not the ZIP folder path.
    expect(await docs(t.db).findOne({ sha256: sha(b.data) })).toMatchObject({
      originalName: b.name,
      docType: "credit_note",
    });
    expect(readdirSync(path.join(t.cfg.STORE_DIR, "ingest"))).toEqual([]); // ZIP removed when done

    const list = await request(t.app).get("/api/ingest-jobs").set("Cookie", t.cookie);
    expect(list.body.items[0]).toMatchObject({ _id: String(job._id), status: "done" });
    expect(list.body.items[0].files).toBeUndefined();
  });

  it.skipIf(!hasFixtures)(
    "resumes after a crash without storing finished files again",
    async () => {
      const a = fixture("BBL192608B016610");
      const b = fixture("BBL272608B054636");
      const jobId = new ObjectId();
      mkdirSync(path.join(t.cfg.STORE_DIR, "ingest"), { recursive: true });
      writeFileSync(
        path.join(t.cfg.STORE_DIR, `ingest/${jobId}.zip`),
        await makeZip([
          [a.name, a.data],
          [b.name, b.data],
        ]),
      );
      // State after a crash: file 0 was stored (not yet parsed or recorded), file 1 not started.
      const r = await receive(Readable.from([a.data]), path.join(t.cfg.STORE_DIR, "tmp"));
      await storePdf(t.db, t.cfg, r, a.name, jobId);
      await t.db.collection<IngestJob>("ingestJobs").insertOne({
        _id: jobId,
        kind: "zip",
        source: "crashed.zip",
        status: "running",
        createdAt: new Date(),
        zipPath: `ingest/${jobId}.zip`,
        total: 2,
        counts: {
          stored: 0,
          duplicate: 0,
          rejected: 0,
          reparsed: 0,
          ok: 0,
          needs_review: 0,
          failed: 0,
        },
        files: [
          { name: a.name, status: "pending" },
          { name: b.name, status: "pending" },
        ],
      });

      await t.ingest.resumeAll();
      await t.ingest.idle();

      const job = await getJob(jobId.toHexString());
      expect(job.status).toBe("done");
      expect(job.counts).toMatchObject({ stored: 2, duplicate: 0, ok: 2 });
      expect(await docs(t.db).countDocuments({ sha256: sha(a.data) })).toBe(1);
      expect(await docs(t.db).findOne({ sha256: sha(a.data) })).toMatchObject({
        parseStatus: "ok",
      });
    },
  );

  it("rejects a ZIP with a path-traversal entry", async () => {
    const zip = await makeZip([["aa/evil.pdf", makePdf("x")]]);
    // yazl refuses to write "..", so patch the name in place (same length, both headers).
    const patched = Buffer.from(
      zip.toString("latin1").replaceAll("aa/evil.pdf", "../evil.pdf"),
      "latin1",
    );
    const res = await upload("evil.zip", patched);
    expect(res.body.results[0]).toMatchObject({ name: "evil.zip", status: "rejected" });
    expect(res.body.results[0].error).toMatch(/ZIP rejected: .*\.\.\/evil\.pdf/);
    expect(await docs(t.db).countDocuments({ originalName: "evil.pdf" })).toBe(0);
  });

  it("rejects ZIPs over the file-count and expanded-size limits", async () => {
    const many = await makeZip(
      Array.from({ length: 9 }, (_, i) => [`f${i}.pdf`, makePdf(`n${i}`)] as [string, Buffer]),
    );
    expect((await upload("many.zip", many)).body.results[0].error).toMatch(
      /9 files, the limit is 8/,
    );
    // 6 MB of zeros compresses to a few KB: a small zip bomb.
    const bomb = await makeZip([["bomb.pdf", Buffer.alloc(6 * 1024 * 1024)]]);
    expect((await upload("bomb.zip", bomb)).body.results[0].error).toMatch(
      /expands to 6 MB, the limit is 5 MB/,
    );
  });

  it("rejects a file that only looks like a ZIP", async () => {
    const res = await upload("fake.zip", Buffer.from("PK\x03\x04 not really a zip", "latin1"));
    expect(res.body.results[0]).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/^ZIP rejected/),
    });
  });
});

describe.skipIf(!hasFixtures)("reparse", () => {
  it("re-parses pending and needs_review documents as a job", async () => {
    const f = fixture("BBL272608B054636");
    // Store it unparsed, like a Phase 1 upload (removing any copy an earlier test stored).
    await docs(t.db).deleteOne({ sha256: sha(f.data) });
    const r = await receive(Readable.from([f.data]), path.join(t.cfg.STORE_DIR, "tmp"));
    const { doc } = await storePdf(t.db, t.cfg, r, f.name);
    expect(doc.parseStatus).toBe("pending");

    const res = await request(t.app)
      .post("/api/documents/reparse")
      .set("Cookie", t.cookie)
      .send({});
    expect(res.status).toBe(202);
    await t.ingest.idle();
    const job = await getJob(res.body.jobId);
    expect(job.kind).toBe("reparse");
    expect(job.files.find((x) => x.name === f.name)).toMatchObject({
      status: "reparsed",
      parseStatus: "ok",
    });
    expect(await docs(t.db).findOne({ _id: doc._id })).toMatchObject({
      parseStatus: "ok",
      total: 913743,
    });
    // Unknown-vendor PDFs stay in needs_review, with their reason.
    expect(job.counts.needs_review).toBeGreaterThan(0);
  });
});

describe("search", () => {
  const search = (query: Record<string, string | number>) =>
    request(t.app).get("/api/documents").query(query).set("Cookie", t.cookie);
  const base = {
    filePath: "x",
    sizeBytes: 1,
    uploadedAt: new Date(),
    vendorId: null,
    parseStatus: "ok" as const,
  };
  const tag = "srch"; // every synthetic doc's name contains this, so assertions ignore other docs

  beforeAll(async () => {
    const rows: [string, string, number, "invoice" | "credit_note", string][] = [
      ["BBL212608B008417", "2025-08-14", 253818, "invoice", "ASCLSC0000008045"],
      ["BBL272608C009451", "2025-08-14", -155565, "credit_note", "ASCLSC0000008045"],
      ["BBL272607B049497", "2025-07-14", 913743, "invoice", "ASCLSC0000009999"],
      ["BBL(1)+X.Y", "2025-06-01", 100, "invoice", "REF"],
    ];
    await docs(t.db).insertMany(
      rows.map(([invoiceNo, invoiceDate, total, docType, bankRef], i) => ({
        ...base,
        sha256: sha(Buffer.from(`search ${i}`)),
        originalName: `${tag}-${i}.pdf`,
        invoiceNo,
        invoiceDate,
        total,
        taxable: total,
        docType,
        bankRef,
        vendor: "Bharti Airtel Ltd",
      })),
    );
  });
  const nos = (res: request.Response) =>
    (res.body.items as DocumentRecord[])
      .filter((d) => d.originalName.startsWith(tag))
      .map((d) => d.invoiceNo);

  it("finds bills by full or partial bill number, any case", async () => {
    expect(nos(await search({ q: "BBL212608B008417" }))).toEqual(["BBL212608B008417"]);
    expect(nos(await search({ q: "c009" }))).toEqual(["BBL272608C009451"]);
    expect(nos(await search({ q: "08417" }))).toEqual(["BBL212608B008417"]);
  });

  it("matches the file name and the bank reference, and treats regex characters literally", async () => {
    expect(nos(await search({ q: `${tag}-2` }))).toEqual(["BBL272607B049497"]);
    expect(nos(await search({ q: "sc0000009999" }))).toEqual(["BBL272607B049497"]);
    expect(nos(await search({ q: "(1)+X." }))).toEqual(["BBL(1)+X.Y"]);
    expect(nos(await search({ q: "BBL.*" }))).toEqual([]);
  });

  it("filters by type, date range and amount typed in rupees", async () => {
    expect(nos(await search({ q: tag, docType: "credit_note" }))).toEqual(["BBL272608C009451"]);
    expect(nos(await search({ q: tag, dateFrom: "2025-07-01", dateTo: "2025-07-31" }))).toEqual([
      "BBL272607B049497",
    ]);
    expect(nos(await search({ q: tag, minTotal: "2538.18", maxTotal: "2,538.18" }))).toEqual([
      "BBL212608B008417",
    ]);
    expect(nos(await search({ q: tag, maxTotal: "-1" }))).toEqual(["BBL272608C009451"]);
  });

  it("sorts and paginates", async () => {
    expect(nos(await search({ q: tag, sort: "total", order: "asc" }))).toEqual([
      "BBL272608C009451",
      "BBL(1)+X.Y",
      "BBL212608B008417",
      "BBL272607B049497",
    ]);
    const page2 = await search({ q: tag, sort: "total", order: "desc", page: 2, pageSize: 3 });
    expect(page2.body).toMatchObject({ total: 4, page: 2, pageSize: 3, pages: 2 });
    expect(nos(page2)).toEqual(["BBL272608C009451"]);
  });

  it("rejects bad parameters with a clear message", async () => {
    for (const [q, msg] of [
      [{ pageSize: 500 }, /pageSize/],
      [{ minTotal: "12.345" }, /amount in rupees/],
      [{ dateFrom: "14/08/2025" }, /date like 2025-08-14/],
      [{ sort: "rawText" }, /sort/],
    ] as const) {
      const res = await search(q);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(msg);
    }
  });

  it("answers a partial bill-number search over 6,000+ documents in under a second", async () => {
    await docs(t.db).insertMany(
      Array.from({ length: 6000 }, (_, i) => ({
        ...base,
        sha256: sha(Buffer.from(`bulk ${i}`)),
        originalName: `bulk-${i}.pdf`,
        invoiceNo: `BBL2${String(i).padStart(5, "0")}B${String(i * 7).padStart(6, "0")}`,
        invoiceDate: "2025-05-01",
        total: i * 100,
        taxable: i * 100,
        docType: "invoice" as const,
      })),
    );
    const started = performance.now();
    const res = await search({ q: "04242B" });
    const ms = performance.now() - started;
    expect(res.body.items.map((d: DocumentRecord) => d.invoiceNo)).toEqual(["BBL204242B029694"]);
    expect(ms).toBeLessThan(1000);
  });

  it("requires login", async () => {
    expect((await request(t.app).get("/api/documents")).status).toBe(401);
    expect((await request(t.app).get("/api/ingest-jobs")).status).toBe(401);
    expect((await request(t.app).get("/api/vendors")).status).toBe(401);
  });
});

describe("ZIP download", () => {
  const contents = [makePdf("dl one"), makePdf("dl two"), makePdf("dl three")];
  let ids: string[];
  beforeAll(async () => {
    ids = [];
    for (const c of contents) ids.push((await upload("Same Name.pdf", c)).body.results[0].id);
  });
  const dl = (app = t.app, cookie = t.cookie) =>
    request(app).post("/api/documents/download").set("Cookie", cookie);

  it("streams the selected originals, numbering colliding names", async () => {
    const res = await dl()
      .send({ ids: ids.slice(0, 2) })
      .buffer(true)
      .parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    const zip = await readZip(res.body as Buffer);
    expect([...zip.keys()]).toEqual(["Same Name.pdf", "Same Name (2).pdf"]);
    expect([...zip.values()]).toEqual(contents.slice(0, 2));
  });

  it("downloads by search filter, also as a form post", async () => {
    const res = await dl()
      .type("form")
      .send({ payload: JSON.stringify({ filter: { q: "Same Name" } }) })
      .buffer(true)
      .parse(binary);
    expect((await readZip(res.body as Buffer)).size).toBe(3);
  });

  it("splits into parts over DOWNLOAD_MAX_FILES", async () => {
    const small = await startTestApp({ DOWNLOAD_MAX_FILES: "2" });
    try {
      for (const c of contents) {
        await request(small.app)
          .post("/api/documents/upload")
          .set("Cookie", small.cookie)
          .attach("files", c, "p.pdf");
      }
      const plan = await dl(small.app, small.cookie).send({ filter: {}, plan: true });
      expect(plan.body).toEqual({ total: 3, parts: 2, partSize: 2 });
      const part2 = await dl(small.app, small.cookie)
        .send({ filter: {}, part: 2 })
        .buffer(true)
        .parse(binary);
      expect(part2.headers["content-disposition"]).toContain("bills-part-2-of-2.zip");
      expect([...(await readZip(part2.body as Buffer)).keys()]).toEqual(["p.pdf"]);
      expect((await dl(small.app, small.cookie).send({ filter: {}, part: 3 })).status).toBe(400);
    } finally {
      await small.close();
    }
  });

  it("validates the request and requires login", async () => {
    expect((await dl().send({})).body.error.message).toMatch(/either ids or filter/);
    expect((await dl().send({ ids: ["../../etc/passwd"] })).status).toBe(400);
    expect((await dl().send({ filter: { q: "no such bill anywhere" } })).status).toBe(404);
    expect((await request(t.app).post("/api/documents/download").send({ ids })).status).toBe(401);
  });
});
