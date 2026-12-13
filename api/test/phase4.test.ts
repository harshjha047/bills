import ExcelJS from "exceljs";
import { ObjectId } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzePdf, validateStatement } from "../src/analyze.js";
import type { AuditRow, AuditRun } from "../src/audit.js";
import type { DocumentRecord, StatementLineRecord } from "../src/db.js";
import type { IngestJob } from "../src/ingest.js";
import { pioneer } from "../src/parsers/pioneer.js";
import type { VendorRecord } from "../src/vendors.js";
import {
  binary,
  fixture,
  hasFixtures,
  hasSamples,
  makePdf,
  makeZip,
  sample,
  startTestApp,
  type TestApp,
} from "./helpers.js";

const analyze = async (folder: string, part: string) => {
  const f = sample(folder, part);
  return analyzePdf(new Uint8Array(f.data), f.name);
};

describe.skipIf(!hasSamples)("parsers", () => {
  it("Pioneer WBAUG25028", async () => {
    const a = await analyze("pioneer", "WBAUG25028");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      vendor: "Pioneer Elabs Limited",
      docType: "invoice",
      invoiceNo: "WBAUG25028",
      invoiceDate: "2025-08-01",
      dueDate: "2025-08-10",
      taxable: 939237,
      igst: 169063,
      cgst: 0,
      sgst: 0,
      total: 1108300,
      customerGstin: "07AAFCF5653C1ZT",
      vendorGstin: "19AACCP0461F1ZN",
    });
    expect(a.parsed!.lineItems).toEqual([
      expect.objectContaining({
        description: expect.stringMatching(/^Internet Access Services .*SAC\.998422.*155Mbps/),
        periodFrom: "2025-08-01",
        periodTo: "2025-08-31",
        currentCharge: 939237,
      }),
    ]);
  });

  it("Pioneer: reads CGST+SGST lines, and sends an unknown tax line to review", async () => {
    const text = (await analyze("pioneer", "WBAUG25028")).rawText;
    const split = pioneer.parse(
      text.replace(
        "IGST Output 18% WB  1,690.63",
        "CGST Output 9%  845.32\nSGST Output 9%  845.31",
      ),
    );
    expect(split).toMatchObject({ cgst: 84532, sgst: 84531, igst: 0, total: 1108300, errors: [] });
    const odd = pioneer.parse(text.replace("IGST Output 18% WB  1,690.63", "Cess 1%  1,690.63"));
    expect(odd.errors).toEqual([
      'Unrecognised line between Subtotal and Total: "Cess 1%  1,690.63"',
      "No tax line (CGST, SGST or IGST) between Subtotal and Total",
    ]);
  });

  it("Pioneer: the April layout (labels beside the address) parses too", async () => {
    const a = await analyze("pioneer", "WBAPR25008");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      invoiceNo: "WBAPR25008",
      invoiceDate: "2025-04-01",
      taxable: 22750000,
      igst: 4095000,
      total: 26845000,
    });
  });

  it("Ctrl S 10006859", async () => {
    const a = await analyze("ctrls", "10006859");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      vendor: "Ctrl S Datacenters Limited",
      invoiceNo: "10006859",
      invoiceDate: "2025-07-01",
      dueDate: "2025-07-16",
      taxable: 1200000,
      cgst: 108000,
      sgst: 108000,
      total: 1416000,
      customerGstin: "27AAFCF5653C1ZR",
      vendorGstin: "27AADCC1951A1Z7",
    });
    expect(a.parsed!.lineItems).toEqual([
      {
        description: "COLOCATION: -Cross Connect : Fiber Cross connect(1qty)",
        periodFrom: "2025-07-01",
        periodTo: "2025-09-30",
        qty: 1,
        unitPrice: 1200000,
        currentCharge: 1200000,
      },
    ]);
  });

  it("Ctrl S 10006841: two pages, four line items that add up to the subtotal", async () => {
    const a = await analyze("ctrls", "10006841");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      taxable: 8088552,
      cgst: 727970,
      sgst: 727970,
      total: 9544492,
    });
    expect(a.parsed!.lineItems.map((l) => l.currentCharge)).toEqual([
      2200002, 1650000, 609375, 3629175,
    ]);
    expect(a.parsed!.lineItems[3]!.description).toMatch(/^Additional 1 kVA .* billing model$/);
  });

  it("Extreme IX statement: summary, rows, and every running balance", async () => {
    const a = await analyze("extreme", "statement");
    expect(a.parseStatus).toBe("ok");
    expect(a.parseErrors).toEqual([]);
    const st = a.parsed!.statement!;
    expect(a.parsed!.docType).toBe("statement");
    expect({ ...st, lines: undefined }).toEqual({
      periodFrom: "2025-04-01",
      periodTo: "2026-03-31",
      openingBalance: 31125684,
      invoicedAmount: 712768262,
      amountPaid: 743893946,
      balanceDue: 0,
      lines: undefined,
    });
    const invoices = st.lines.filter((l) => l.type === "invoice" && l.date === "2025-04-01");
    expect(invoices.map((l) => [l.reference, l.amount])).toEqual([
      ["C015745", 1456120],
      ["CM07934", 13570000],
      ["C015717", 35400000],
      ["C015722", 14160000],
      ["CM07962", 3705200],
      ["CC03313", 4130000],
    ]);
    expect(st.lines.find((l) => l.type === "credit_note")).toMatchObject({
      date: "2025-04-23",
      number: "CNM-0296",
      reference: "CM07962",
      amount: -3705200,
    });
    expect(st.lines[0]).toMatchObject({ type: "opening", amount: 31125684, balance: 31125684 });
    expect(st.lines.at(-1)).toMatchObject({
      type: "tax_withheld",
      reference: "K0068",
      payment: 40000,
      balance: 0,
    });
    // The one row type that was not described: kept as "other", with a warning, and it still reconciles.
    expect(st.lines.filter((l) => l.type === "other")).toEqual([
      expect.objectContaining({ typeText: "Payment Refund", payment: -80, date: "2026-01-15" }),
    ]);
    expect(a.parsed!.warnings).toEqual([
      'Row on 15.01.2026: unexpected type "Payment Refund", stored as "other"',
    ]);
    const counts: Record<string, number> = {};
    for (const l of st.lines) counts[l.type] = (counts[l.type] ?? 0) + 1;
    expect(counts).toEqual({
      opening: 1,
      invoice: 81,
      payment: 123,
      tax_withheld: 59,
      credit_note: 7,
      other: 1,
    });
  });

  it("names the row whose running balance fails, and checks the summary", async () => {
    const st = (await analyze("extreme", "statement")).parsed!.statement!;
    st.lines[4]!.balance! += 100;
    st.balanceDue = 1;
    const errors = validateStatement(st);
    expect(errors[0]).toBe(
      "Row 5 (2025-04-01, Invoice, page 1): running balance should be 9,57,118.04, the statement shows 9,57,119.04",
    );
    expect(errors).toContain(
      "Summary does not add up: opening + invoiced - paid = 0.00, balance due is 0.01",
    );
  });
});

describe.skipIf(!hasSamples)("with an app", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(() => t?.close());
  const post = (path: string) => request(t.app).post(path).set("Cookie", t.cookie);
  const get = (path: string) => request(t.app).get(path).set("Cookie", t.cookie);
  const upload = async (name: string, data: Buffer) =>
    (await post("/api/documents/upload").attach("files", data, name)).body.results[0];
  const docs = () => t.db.collection<DocumentRecord>("documents");
  const vendorId = async (name: string) =>
    (await t.db.collection<VendorRecord>("vendors").findOne({ name }))!._id!.toHexString();

  describe("ZIP import of mixed vendors", () => {
    it("files each bill under its vendor and sends the rest to review with a reason", async () => {
      const entries: [string, Buffer][] = [
        ["mixed/pioneer.pdf", sample("pioneer", "WBAUG25028").data],
        ["mixed/ctrls-1.pdf", sample("ctrls", "10006859").data],
        ["mixed/ctrls-2.pdf", sample("ctrls", "10006841").data],
        ["mixed/extreme.pdf", sample("extreme", "statement").data],
        ["mixed/other.pdf", makePdf("Tax invoice from Some Other Co")],
        ["mixed/scan.pdf", makePdf(null)],
      ];
      if (hasFixtures) entries.push(["mixed/airtel.pdf", fixture("BBL212608B008417").data]);
      const res = await upload("mixed.zip", await makeZip(entries));
      await t.ingest.idle();
      const job = (await get(`/api/ingest-jobs/${res.jobId}`)).body as IngestJob;
      expect(job.status).toBe("done");
      const by = Object.fromEntries(
        job.files.map((f) => [f.name.replace("mixed/", ""), f.parseStatus]),
      );
      expect(by).toMatchObject({
        "pioneer.pdf": "ok",
        "ctrls-1.pdf": "ok",
        "ctrls-2.pdf": "ok",
        "extreme.pdf": "ok",
        "other.pdf": "needs_review",
        "scan.pdf": "failed",
      });
      const vendorOf = async (name: string) =>
        (await docs().findOne({ originalName: name }))?.vendor;
      expect(await vendorOf("pioneer.pdf")).toBe("Pioneer Elabs Limited");
      expect(await vendorOf("ctrls-2.pdf")).toBe("Ctrl S Datacenters Limited");
      expect(await vendorOf("extreme.pdf")).toBe("Extreme Infocom Pvt. Ltd.");
      if (hasFixtures) expect(await vendorOf("airtel.pdf")).toBe("Bharti Airtel Ltd");
      expect(await docs().findOne({ originalName: "other.pdf" })).toMatchObject({
        reviewReason: "unknown_vendor",
      });
      expect(await docs().findOne({ originalName: "scan.pdf" })).toMatchObject({
        reviewReason: "no_text",
      });
    });

    it("stores the statement's summary on the document and every row in statementLines", async () => {
      const st = (await docs().findOne({ originalName: "extreme.pdf" }))!;
      expect(st).toMatchObject({
        docType: "statement",
        periodFrom: "2025-04-01",
        periodTo: "2026-03-31",
        openingBalance: 31125684,
        balanceDue: 0,
      });
      const lines = t.db.collection<StatementLineRecord>("statementLines");
      expect(await lines.countDocuments({ documentId: st._id })).toBe(272);
      expect(
        await lines.findOne({ vendorId: st.vendorId, reference: "C015745", type: "invoice" }),
      ).toMatchObject({
        amount: 1456120,
        date: "2025-04-01",
      });
      const idx = await lines.indexes();
      expect(idx.some((i) => i.key.vendorId === 1 && i.key.reference === 1)).toBe(true);
      expect(idx.some((i) => i.key.documentId === 1)).toBe(true);
    });
  });

  describe("review queue", () => {
    it("lists documents to review, with a count per reason and filters", async () => {
      const res = await get("/api/review");
      expect(res.body.counts).toMatchObject({ unknown_vendor: 1, no_text: 1 });
      const scans = await get("/api/review").query({ reason: "no_text" });
      expect(scans.body.items.map((d: DocumentRecord) => d.originalName)).toEqual(["scan.pdf"]);
      const other = res.body.items.find((d: DocumentRecord) => d.originalName === "other.pdf");
      const detail = await get(`/api/documents/${other._id}`);
      expect(detail.body.textPreview).toEqual(["Tax invoice from Some Other Co"]);
      expect(detail.body.rawText).toBeUndefined();
    });

    it("approve with edits keeps the history, never touches rawText, and the corrected bill is searchable", async () => {
      const d = (await docs().findOne({ originalName: "other.pdf" }))!;
      const res = await post(`/api/review/${d._id}/approve`).send({
        fields: {
          vendorId: await vendorId("Pioneer Elabs Limited"),
          docType: "invoice",
          invoiceNo: "upjun25025",
          invoiceDate: "2025-06-01",
          dueDate: "2025-06-10",
          taxable: "1,000.00",
          igst: "180",
          total: 1180,
        },
      });
      expect(res.status).toBe(200);
      const now = (await docs().findOne({ _id: d._id }))!;
      expect(now).toMatchObject({
        parseStatus: "ok",
        manuallyVerified: true,
        reviewReason: null,
        invoiceNo: "UPJUN25025",
        taxable: 100000,
        igst: 18000,
        totalTax: 18000,
        total: 118000,
        vendor: "Pioneer Elabs Limited",
        rawText: d.rawText,
      });
      expect(now.edits).toHaveLength(1);
      expect(now.edits![0]).toMatchObject({
        action: "approve",
        before: { parseStatus: "needs_review", parseErrors: ["unknown vendor"], invoiceNo: null },
        after: { invoiceNo: "UPJUN25025", total: 118000 },
      });
      const found = await get("/api/documents").query({ q: "upjun25025" });
      expect(found.body.items).toEqual([
        expect.objectContaining({
          invoiceNo: "UPJUN25025",
          total: 118000,
          parseStatus: "ok",
          vendor: "Pioneer Elabs Limited",
        }),
      ]);
    });

    it("a mismatch needs an explicit approve-anyway with a note; a scan can be approved by typing the fields", async () => {
      const scan = (await docs().findOne({ originalName: "scan.pdf" }))!;
      const fields = {
        vendorId: await vendorId("Ctrl S Datacenters Limited"),
        docType: "invoice",
        invoiceNo: "10009999",
        invoiceDate: "2025-07-01",
        taxable: "100.00",
        cgst: "9.00",
        sgst: "9.00",
        total: "120.00",
      };
      const plain = await post(`/api/review/${scan._id}/approve`).send({ fields });
      expect(plain.status).toBe(409);
      expect(plain.body.error).toMatchObject({
        code: "needs_confirmation",
        message: expect.stringMatching(/Taxable \+ taxes = 118\.00, but the total is 120\.00/),
      });
      const noNote = await post(`/api/review/${scan._id}/approve`).send({
        fields,
        approveAnyway: true,
      });
      expect(noNote.body.error.message).toBe("Approving anyway needs a short note");
      const ok = await post(`/api/review/${scan._id}/approve`).send({
        fields,
        approveAnyway: true,
        note: "Rounding by vendor",
      });
      expect(ok.status).toBe(200);
      const now = (await docs().findOne({ _id: scan._id }))!;
      expect(now).toMatchObject({
        parseStatus: "ok",
        manuallyVerified: true,
        total: 12000,
        rawText: "",
      });
      expect(now.edits![0]).toMatchObject({
        note: "Rounding by vendor",
        before: { parseStatus: "failed" },
      });
      const missing = await post(`/api/review/${scan._id}/approve`).send({
        fields: { vendorId: fields.vendorId, docType: "invoice" },
      });
      expect(missing.body.error.message).toBe("Fill in: invoiceNo, invoiceDate, total");
    });

    it("assigns a vendor to several documents at once", async () => {
      const a = await upload("a.pdf", makePdf("Unknown layout A"));
      const b = await upload("b.pdf", makePdf("Unknown layout B"));
      const vid = await vendorId("Ctrl S Datacenters Limited");
      const res = await post("/api/review/assign-vendor").send({
        ids: [a.id, b.id],
        vendorId: vid,
      });
      expect(res.body).toEqual({ updated: 2 });
      for (const id of [a.id, b.id]) {
        const d = (await docs().findOne({ _id: new ObjectId(id as string) }))!;
        expect(d).toMatchObject({
          vendor: "Ctrl S Datacenters Limited",
          parseStatus: "needs_review",
        });
        expect(d.edits![0]).toMatchObject({
          action: "assign_vendor",
          before: { vendorId: null },
          after: { vendor: "Ctrl S Datacenters Limited" },
        });
      }
      const bad = await post("/api/review/assign-vendor").send({
        ids: [a.id],
        vendorId: new ObjectId().toHexString(),
      });
      expect(bad.status).toBe(400);
    });

    it("reparse picks up Pioneer and Ctrl S files stored before their parsers existed", async () => {
      const ids: ObjectId[] = [];
      for (const [folder, part] of [
        ["pioneer", "MHAUG25052"],
        ["ctrls", "10006859"],
      ] as const) {
        const f = sample(folder, part);
        const r = await upload(
          `old-${f.name}`,
          Buffer.concat([f.data, Buffer.from("\n% stored in phase 2\n")]),
        );
        ids.push(new ObjectId(r.id as string));
      }
      // How Phase 2 left them: unknown vendor.
      await docs().updateMany(
        { _id: { $in: ids } },
        {
          $set: {
            parseStatus: "needs_review",
            parseErrors: ["unknown vendor"],
            reviewReason: "unknown_vendor",
            vendorId: null,
            invoiceNo: null,
          },
        },
      );
      const res = await post("/api/documents/reparse").send({});
      expect(res.status).toBe(202);
      await t.ingest.idle();
      const job = (await get(`/api/ingest-jobs/${res.body.jobId}`)).body as IngestJob;
      const nowOk = job.files.filter((f) => f.parseStatus === "ok").map((f) => f.name);
      expect(nowOk).toEqual(
        expect.arrayContaining(["old-Fab five-MHAUG25052.pdf", "old-0010006859.PDF"]),
      );
      expect(
        await docs().countDocuments({ _id: { $in: ids }, parseStatus: "ok", reviewReason: null }),
      ).toBe(2);

      // Re-running one document by hand records it in the history.
      const one = await post(`/api/review/${ids[0]}/reparse`);
      expect(one.body).toMatchObject({ parseStatus: "ok", changed: false });
      expect((await docs().findOne({ _id: ids[0] }))!.edits!.at(-1)).toMatchObject({
        action: "reparse",
      });
    });
  });

  describe("vendor management", () => {
    const patch = (id: string, body: object) =>
      request(t.app).patch(`/api/vendors/${id}`).set("Cookie", t.cookie).send(body);
    const removeAlias = (id: string, alias: string) =>
      request(t.app).delete(`/api/vendors/${id}/aliases`).query({ alias }).set("Cookie", t.cookie);

    it("creates vendors, manages aliases and the TDS rate, and keeps hasParser and matchSource fixed", async () => {
      const created = await post("/api/vendors").send({
        name: "Acme Fibre Pvt Ltd",
        aliases: ["ACME FIBRE"],
        gstin: "07aabca1234a1z5",
        tdsRate: 0.01,
      });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        name: "Acme Fibre Pvt Ltd",
        aliases: ["Acme Fibre Pvt Ltd", "ACME FIBRE"],
        hasParser: false,
        matchSource: "document",
        tdsRate: 0.01,
        gstin: "07AABCA1234A1Z5",
      });
      const id = created.body._id as string;
      expect((await post("/api/vendors").send({ name: "Acme Fibre Private Limited" })).status).toBe(
        409,
      ); // same key
      expect(
        (await post(`/api/vendors/${id}/aliases`).send({ alias: "CtrlS" })).body.error.message,
      ).toBe("That name already belongs to Ctrl S Datacenters Limited");
      expect(
        (await post(`/api/vendors/${id}/aliases`).send({ alias: "Acme Networks" })).body.aliases,
      ).toContain("Acme Networks");
      expect((await removeAlias(id, "ACME FIBRE")).body.aliases).toEqual([
        "Acme Fibre Pvt Ltd",
        "Acme Networks",
      ]);
      expect((await removeAlias(id, "Acme Fibre Pvt Ltd")).status).toBe(400);
      const airtel = await vendorId("Bharti Airtel Ltd");
      const patched = await patch(airtel, {
        tdsRate: 0.01,
        hasParser: false,
        matchSource: "statement",
      });
      expect(patched.body).toMatchObject({
        tdsRate: 0.01,
        hasParser: true,
        matchSource: "document",
      });
      expect((await patch(airtel, { tdsRate: 0.5 })).status).toBe(400);
      expect((await patch(airtel, { gstin: "nope" })).status).toBe(400);
      await patch(airtel, { tdsRate: 0.02 });
      const list = await get("/api/vendors");
      expect(
        list.body.items.find((v: VendorRecord) => v.name === "Pioneer Elabs Limited").documents,
      ).toBeGreaterThan(0);
    });

    it("requires login", async () => {
      for (const [m, p] of [
        ["get", "/api/review"],
        ["post", "/api/vendors"],
        ["post", `/api/review/${new ObjectId()}/approve`],
        ["post", "/api/review/assign-vendor"],
      ] as const) {
        expect((await request(t.app)[m](p)).status).toBe(401);
      }
    });
  });

  describe("audit", () => {
    const d = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day));
    async function workbook(rows: unknown[][]) {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet("s");
      for (const r of rows) ws.addRow(r);
      return Buffer.from(await wb.xlsx.writeBuffer());
    }
    async function audit(app: TestApp, file: Buffer, extra: object = {}) {
      const pv = await request(app.app)
        .post("/api/audits/preview")
        .set("Cookie", app.cookie)
        .attach("file", file, "sheet.xlsx");
      expect(pv.status, JSON.stringify(pv.body)).toBe(200);
      const res = await request(app.app)
        .post("/api/audits")
        .set("Cookie", app.cookie)
        .field("mapping", JSON.stringify({ columns: pv.body.proposed, ...extra }))
        .attach("file", file, "sheet.xlsx");
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      await app.audits.idle();
      const run = (
        await request(app.app).get(`/api/audits/${res.body.id}`).set("Cookie", app.cookie)
      ).body as AuditRun;
      const rows = await app.db
        .collection<AuditRow>("auditRows")
        .find({ auditRunId: new ObjectId(res.body.id as string) })
        .toArray();
      return {
        run,
        rows,
        byNo: (no: string) => rows.find((r) => r.invoiceNo === no && r.rowNo !== null)!,
        extras: rows.filter((r) => r.status === "extra_on_file"),
      };
    }
    const PURCHASE = ["Invoice Date", "Particulars", "CSIN", "Amount", "CGST", "SGST", "TOTAL"];

    it("compares a Pioneer row with its PDF: amount_mismatch and tax_type_mismatch", async () => {
      const r = await audit(
        t,
        await workbook([
          PURCHASE,
          [d(2025, 8, 1), "PIONEER ELABS LIMITED", "WBAUG25028", 7700, 693, 693, 9086],
        ]),
      );
      const row = r.byNo("WBAUG25028");
      expect(row.status).toBe("amount_mismatch");
      expect(row.issues.map((i) => i.message)).toEqual([
        "Tax type differs: sheet has CGST+SGST, PDF has IGST",
        "Taxable differs: sheet 7,700.00, PDF 9,392.37, difference 1,692.37",
        "Total differs: sheet 9,086.00, PDF 11,083.00, difference 1,997.00",
      ]);
      expect(row.pdf!.originalName).toBe("pioneer.pdf");
    });

    it("audits the Extreme sheet against the statement: altered amount, and a missing invoice as extra", async () => {
      const r = await audit(
        t,
        await workbook([
          ["ID", "Issue Date", "Due Date", "Amount", "Outstanding", "Details", "Status"],
          ["C015745", "01-04-2025", "15-04-2025", 14561.2, 0, "Port", "Paid"],
          ["CM07934", "01-04-2025", "15-04-2025", 135000, 0, "Port", "Paid"],
          ["CC03313", d(2025, 4, 1), d(2025, 4, 15), 41300, 0, "Port", "Paid"],
        ]),
        { fixedVendorId: await vendorId("Extreme Infocom Pvt. Ltd.") },
      );
      expect(r.byNo("C015745")).toMatchObject({ status: "found", issues: [] });
      expect(r.byNo("C015745").pdf).toMatchObject({
        originalName: "extreme.pdf",
        total: 1456120,
        invoiceDate: "2025-04-01",
      });
      expect(r.byNo("CM07934").status).toBe("amount_mismatch");
      expect(r.byNo("CM07934").issues[0]!.message).toBe(
        "Total differs: sheet 1,35,000.00, PDF 1,35,700.00, difference 700.00",
      );
      expect(r.byNo("CC03313").status).toBe("found");
      expect(r.extras.map((x) => x.invoiceNo).sort()).toEqual(["C015717", "C015722", "CM07962"]);
      expect(r.extras[0]!.issues[0]!.message).toBe(
        "On the statement, but no row of the sheet lists it",
      );
    });

    it("lists vendors with bills in the sheet's dates but no rows, in the results and the report", async () => {
      const r = await audit(
        t,
        await workbook([
          PURCHASE,
          [d(2025, 4, 1), "PIONEER ELABS LIMITED", "WBAPR25008", 227500, null, null, 268450],
          [d(2025, 8, 1), "PIONEER ELABS LIMITED", "WBAUG25028", 9392.37, null, null, 11083],
        ]),
      );
      const names = r.run.vendorsNotInSheet!.map((v) => v.name);
      expect(names).toEqual(
        expect.arrayContaining(["Ctrl S Datacenters Limited", "Extreme Infocom Pvt. Ltd."]),
      );
      expect(r.extras.every((x) => x.vendorName === "Pioneer Elabs Limited")).toBe(true); // not listed as extras

      const report = await get(`/api/audits/${r.run._id}/report`).buffer(true).parse(binary);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(report.body as never);
      const sheet = wb.getWorksheet("Vendors not in sheet")!;
      const inReport = [];
      for (let i = 2; i <= sheet.rowCount; i++) inReport.push(sheet.getRow(i).getCell(1).value);
      expect(inReport).toEqual(names);
    });

    it("with only the two Ctrl S samples on file, that section lists Ctrl S with 2 bills", async () => {
      const only = await startTestApp();
      try {
        for (const part of ["10006859", "10006841"]) {
          const f = sample("ctrls", part);
          await request(only.app)
            .post("/api/documents/upload")
            .set("Cookie", only.cookie)
            .attach("files", f.data, f.name);
        }
        const file = await workbook([
          PURCHASE,
          [d(2025, 4, 1), "PIONEER ELABS LIMITED", "X1", 100, 9, 9, 118],
          [d(2025, 8, 1), "PIONEER ELABS LIMITED", "X2", 100, 9, 9, 118],
        ]);
        const r = await audit(only, file);
        expect(r.run.vendorsNotInSheet!.map((v) => [v.name, v.bills, v.total])).toEqual([
          ["Ctrl S Datacenters Limited", 2, 1416000 + 9544492],
        ]);
      } finally {
        await only.close();
      }
    });
  });
});
