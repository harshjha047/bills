import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { ObjectId } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditRow, AuditRun } from "../src/audit.js";
import type { DocumentRecord } from "../src/db.js";
import type { VendorRecord } from "../src/vendors.js";
import { binary, fixture, hasFixtures, makeZip, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp({ AUDIT_MAX_UPLOAD_MB: "2" });
});
afterAll(() => t?.close());

const PURCHASE = [
  "Invoice Date",
  "Particulars",
  "CSIN",
  "Amount",
  "CGST",
  "SGST",
  "TOTAL",
  "TDS",
  "TOTAL PAID ",
  "BANK REFE",
  "BANK DATE ",
  "AMOUNT ",
];
const d = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day)); // a date cell, as Excel stores it

async function workbook(sheets: Record<string, unknown[][]>) {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = wb.addWorksheet(name);
    for (const r of rows) ws.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const post = (path: string) => request(t.app).post(path).set("Cookie", t.cookie);
const preview = (file: Buffer, sheet?: string) => {
  const r = post("/api/audits/preview");
  if (sheet) r.field("sheet", sheet);
  return r.attach("file", file, "purchase.xlsx");
};
const vendorId = async (name: string) =>
  (await t.db.collection<VendorRecord>("vendors").findOne({ name }))!._id!.toHexString();

/** Starts an audit, waits for it, and returns the run and its rows by row number. */
async function audit(file: Buffer, mapping: object, sheet?: string) {
  const r = post("/api/audits").field("mapping", JSON.stringify(mapping));
  if (sheet) r.field("sheet", sheet);
  const res = await r.attach("file", file, "purchase.xlsx");
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  await t.audits.idle();
  const run = (await request(t.app).get(`/api/audits/${res.body.id}`).set("Cookie", t.cookie))
    .body as AuditRun;
  const rows = await t.db
    .collection<AuditRow>("auditRows")
    .find({ auditRunId: new ObjectId(res.body.id as string) })
    .toArray();
  const byRow = new Map(rows.filter((x) => x.rowNo !== null).map((x) => [x.rowNo!, x]));
  return { run, rows, byRow, extras: rows.filter((x) => x.status === "extra_on_file") };
}

describe.skipIf(!hasFixtures)("the known findings, with the sample Airtel bills on file", () => {
  // Built from the real purchase rows; the last two rows are a blank row and the totals row.
  const rows: unknown[][] = [
    PURCHASE,
    [
      d(2025, 8, 14),
      "BHARTI AIRTEL LTD",
      "BBL212608B008417",
      2151,
      193.59,
      193.59,
      2538.18,
      43.02,
      2495.16,
      "UTR0001",
      d(2025, 9, 2),
      12740.86,
    ],
    [
      "14-08-2025",
      "Bharti Airtel Ltd",
      "BBL232608B010279",
      2151,
      193.59,
      193.59,
      2538.18,
      43.02,
      2495.16,
      "UTR0001",
      d(2025, 9, 2),
      null,
    ],
    [
      d(2025, 8, 14),
      "Bharti Airtel Ltd ",
      "bbl192608b 016610",
      2151,
      193.59,
      193.59,
      2538.18,
      43.02,
      2495.16,
      "UTR0001",
      d(2025, 9, 2),
      null,
    ],
    [
      d(2025, 8, 14),
      "BHARTI AIRTEL LTD",
      "BBL272608B054636",
      7743,
      696.87,
      696.87,
      9136.74,
      154.86,
      8981.88,
      "UTR0001",
      d(2025, 9, 2),
      null,
    ],
    [
      d(2025, 8, 20),
      "PIONEER ELABS LIMITED",
      "WBAUG25028",
      10000,
      900,
      900,
      11800,
      200,
      11600,
      "UTR0002",
      d(2025, 9, 5),
      11600,
    ],
    [
      d(2025, 12, 5),
      "Pioneer Elabs Limited",
      "MHDEC25011",
      5000,
      450,
      450,
      5900,
      100,
      5800,
      "UTR0003",
      d(2025, 12, 20),
      5800,
    ],
    [
      d(2025, 12, 5),
      "PIONEER ELABS LIMITED",
      "MHDEC25011",
      5000,
      450,
      450,
      5900,
      100,
      5800,
      "UTR0004",
      d(2025, 12, 22),
      5800,
    ],
    [],
    [null, "total", null, 34347, 3073.65, 3073.65, 40494.3, 686.94, 39807.36, null, null, 30140.86],
  ];
  let result: Awaited<ReturnType<typeof audit>>;

  beforeAll(async () => {
    for (const no of [
      "BBL212608B008417",
      "BBL232608B010279",
      "BBL192608B016610",
      "BBL272608B054636",
      "BBL272608C009451",
    ]) {
      const f = fixture(no);
      await post("/api/documents/upload").attach("files", f.data, f.name);
    }
    const file = await workbook({ "purchase 25-26": rows });
    const pv = await preview(file);
    expect(pv.status).toBe(200);
    result = await audit(file, { columns: pv.body.proposed });
  });

  it("finds the three matching bills, whatever the vendor spelling, date format or invoice-number spacing", () => {
    for (const rowNo of [2, 3, 4])
      expect(result.byRow.get(rowNo)).toMatchObject({ status: "found", issues: [] });
    expect(result.byRow.get(3)!.sheet!.invoiceDate).toBe("2025-08-14");
    expect(result.byRow.get(4)!.pdf!.invoiceNo).toBe("BBL192608B016610");
  });

  it("reports BBL272608B054636 as amount_mismatch with the differences", () => {
    const r = result.byRow.get(5)!;
    expect(r.status).toBe("amount_mismatch");
    expect(r.issues.map((i) => i.message)).toEqual([
      "Taxable differs: sheet 7,743.00, PDF 7,743.59, difference 0.59",
      "Total differs: sheet 9,136.74, PDF 9,137.43, difference 0.69",
    ]);
  });

  // Since Phase 4 Pioneer has a parser: without its PDFs on file these rows are missing_pdf.
  it("checks the Pioneer rows against PDFs, and marks the repeated MHDEC25011 duplicate", () => {
    expect(result.byRow.get(6)!.status).toBe("missing_pdf");
    expect(result.byRow.get(6)!.issues.map((i) => i.code)).toEqual(["missing_pdf"]);
    for (const [rowNo, other] of [
      [7, 8],
      [8, 7],
    ]) {
      const r = result.byRow.get(rowNo!)!;
      expect(r.status).toBe("missing_pdf");
      expect(r.issues.map((i) => i.code)).toEqual(["missing_pdf", "duplicate"]);
      expect(r.issues[1]!.message).toBe(`Invoice MHDEC25011 also appears on row ${other}`);
      expect(r.sheet!.bankRef).toBe(rowNo === 7 ? "UTR0003" : "UTR0004");
    }
  });

  it("lists the credit note on file that the sheet never recorded", () => {
    expect(result.extras.map((x) => [x.invoiceNo, x.pdf!.docType, x.pdf!.total])).toEqual([
      ["BBL272608C009451", "credit_note", -155565],
    ]);
  });

  it("skips the blank and totals rows, listing them, and gives every other row one status", () => {
    expect(result.run.skipped).toEqual([
      { rowNo: 9, reason: "Blank row" },
      { rowNo: 10, reason: "Totals row" },
    ]);
    expect(result.run.status).toBe("done");
    expect(result.run.progress).toEqual({ done: 7, total: 7 });
    expect(result.run.counts).toEqual({
      found: 3,
      amount_mismatch: 1,
      missing_pdf: 3,
      extra_on_file: 1,
    });
    expect(result.run.dateRange).toEqual({ from: "2025-08-14", to: "2025-12-05" });
  });

  it("serves rows filtered by status and issue, searched by invoice number, and paginated", async () => {
    const get = (q: Record<string, string | number>) =>
      request(t.app).get(`/api/audits/${result.run._id}/rows`).query(q).set("Cookie", t.cookie);
    expect((await get({})).body.total).toBe(7);
    expect((await get({ status: "found" })).body.items.map((r: AuditRow) => r.rowNo)).toEqual([
      2, 3, 4,
    ]);
    expect((await get({ issue: "duplicate" })).body.items.map((r: AuditRow) => r.rowNo)).toEqual([
      7, 8,
    ]);
    expect((await get({ q: "c009" })).body.total).toBe(0); // extras are on their own tab
    expect((await get({ status: "extra_on_file", q: "c009" })).body.items[0].invoiceNo).toBe(
      "BBL272608C009451",
    );
    expect((await get({ q: "mhdec 25011" })).body.total).toBe(2);
    const page2 = (await get({ pageSize: 3, page: 2 })).body;
    expect(page2).toMatchObject({ total: 7, page: 2, pages: 3 });
    expect(page2.items.map((r: AuditRow) => r.rowNo)).toEqual([5, 6, 7]);
    expect((await get({ status: "bogus" })).status).toBe(400);
  });

  it("downloads an Excel report that matches the results", async () => {
    const res = await request(t.app)
      .get(`/api/audits/${result.run._id}/report`)
      .set("Cookie", t.cookie)
      .buffer(true)
      .parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(
      /attachment; filename="audit-purchase-\d{4}-\d{2}-\d{2}\.xlsx"/,
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as never); // exceljs types predate Node's generic Buffer
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      "Summary",
      "Audit",
      "Extra on file",
      "Vendors not in sheet",
    ]);

    const sheet = wb.getWorksheet("Audit")!;
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual([
      "Row",
      ...PURCHASE,
      "Status",
      "Issues",
      "Matched file",
      "PDF taxable",
      "PDF CGST",
      "PDF SGST",
      "PDF IGST",
      "PDF total",
    ]);
    expect(sheet.views[0]).toMatchObject({ state: "frozen", ySplit: 1 });
    expect(sheet.autoFilter).toBeTruthy();
    expect(sheet.rowCount).toBe(8); // header + 7 audited rows
    const row5 = sheet.getRow(5);
    expect(row5.getCell(1).value).toBe(5); // original row number kept
    expect(row5.getCell(4).value).toBe("BBL272608B054636");
    expect(row5.getCell(14).value).toBe("Amount mismatch");
    expect(row5.getCell(15).value).toBe(
      "Taxable differs: sheet 7,743.00, PDF 7,743.59, difference 0.59\nTotal differs: sheet 9,136.74, PDF 9,137.43, difference 0.69",
    );
    expect(row5.getCell(16).value).toBe("21-100209745-BBL272608B054636-BW-14-Aug-2025.pdf");
    expect(row5.getCell(17).value).toBe(7743.59);
    expect(row5.getCell(21).value).toBe(9137.43);
    expect((row5.getCell(14).fill as ExcelJS.FillPattern).fgColor?.argb).toBe("FFFFC7CE");
    expect((sheet.getRow(6).getCell(14).fill as ExcelJS.FillPattern).fgColor?.argb).toBe(
      "FFFFC7CE",
    );
    expect((sheet.getRow(2).getCell(2).value as Date).toISOString()).toBe(
      "2025-08-14T00:00:00.000Z",
    );

    const extra = wb.getWorksheet("Extra on file")!;
    expect((extra.getRow(2).values as unknown[]).slice(1, 4)).toEqual([
      "Bharti Airtel Ltd",
      "BBL272608C009451",
      new Date("2025-08-14T00:00:00.000Z"),
    ]);
    expect(extra.getRow(2).getCell(9).value).toBe(-1555.65);

    const summary = (wb.getWorksheet("Summary")!.getSheetValues() as unknown[][])
      .filter(Boolean)
      .map((r) => r.slice(1, 3));
    expect(summary).toEqual(
      expect.arrayContaining([
        ["Input file", "purchase.xlsx"],
        ["Sheet", "purchase 25-26"],
        ["Amount tolerance", "₹0.05"],
        ["TDS tolerance", "₹1.00"],
        ["Date tolerance", "0 days"],
        ["Found", 3],
        ["Amount mismatch", 1],
        ["Missing PDF", 3],
        ["Extra on file", 1],
        ["Skipped rows (2)"],
        [9, "Blank row"],
        [10, "Totals row"],
      ]),
    );
  });
});

describe("mapping", () => {
  it("proposes a mapping, then reuses a saved one for the same layout, even reordered", async () => {
    const file = await workbook({
      "purchase 25-26": [PURCHASE, [d(2025, 8, 1), "Bharti Airtel Ltd", "X1", 100, 9, 9, 118]],
    });
    const first = await preview(file);
    expect(first.body).toMatchObject({
      sheet: "purchase 25-26",
      headerRow: 1,
      rowCount: 1,
      savedMapping: null,
    });
    expect(first.body.proposed).toMatchObject({
      invoiceNo: "csin",
      vendor: "particulars",
      bankAmount: "amount#2",
    });
    expect(first.body.sample[0]).toMatchObject({
      rowNo: 2,
      cells: { "invoice date": "2025-08-01", csin: "X1", amount: 100 },
    });
    expect(
      first.body.fields
        .filter((f: { required: boolean }) => f.required)
        .map((f: { field: string }) => f.field),
    ).toEqual(["invoiceDate", "invoiceNo", "total"]);

    const columns = { ...first.body.proposed, bankAmount: undefined };
    const saved = await post("/api/mappings").send({
      name: "Purchase register",
      fingerprint: first.body.fingerprint,
      columns,
    });
    expect(saved.status).toBe(200);

    const reordered = await workbook({ other: [[...PURCHASE].reverse(), []] });
    const again = await preview(reordered);
    expect(again.body.fingerprint).toBe(first.body.fingerprint);
    expect(again.body.savedMapping).toMatchObject({
      name: "Purchase register",
      _id: saved.body._id,
    });
    expect(again.body.proposed.bankAmount).toBeUndefined(); // the saved choice, not a fresh proposal

    const list = await request(t.app)
      .get("/api/mappings")
      .query({ fingerprint: first.body.fingerprint })
      .set("Cookie", t.cookie);
    expect(list.body.items).toHaveLength(1);
  });

  it("lets the user pick the sheet in a workbook with several", async () => {
    const file = await workbook({
      Notes: [["nothing here"]],
      "purchase 25-26": [PURCHASE, [d(2025, 8, 1), "Bharti Airtel Ltd", "X1", 100, 9, 9, 118]],
    });
    const first = await preview(file);
    expect(first.status).toBe(400);
    expect(first.body.error.message).toMatch(/No header row found in "Notes"/);
    const picked = await preview(file, "purchase 25-26");
    expect(picked.body.sheets.map((s: { name: string }) => s.name)).toEqual([
      "Notes",
      "purchase 25-26",
    ]);
    expect(picked.body.sheet).toBe("purchase 25-26");
  });

  it("audits a sheet without a vendor column using a fixed vendor (Extreme IX layout)", async () => {
    const file = await workbook({
      Sheet1: [
        ["ID", "Issue Date", "Due Date", "Amount", "Outstanding", "Details", "Status"],
        ["EIX-1001", "01-08-2025", "15-08-2025", 5900, 0, "Port charges", "Paid"],
        ["EIX-1002", d(2025, 9, 1), d(2025, 9, 15), 5900, 5900, "Port charges", "Due"],
      ],
    });
    const pv = await preview(file);
    const noVendor = await post("/api/audits")
      .field("mapping", JSON.stringify({ columns: pv.body.proposed }))
      .attach("file", file, "x.xlsx");
    expect(noVendor.status).toBe(400);
    expect(noVendor.body.error.message).toBe(
      "Choose a vendor column, or one vendor for the whole sheet",
    );

    const r = await audit(file, {
      columns: pv.body.proposed,
      fixedVendorId: await vendorId("Extreme Infocom Pvt. Ltd."),
    });
    expect(r.run.mapping.fixedVendorName).toBe("Extreme Infocom Pvt. Ltd.");
    expect(
      [...r.byRow.values()].map((x) => [x.rowNo, x.status, x.vendorName, x.sheet!.invoiceDate]),
    ).toEqual([
      [2, "missing_pdf", "Extreme Infocom Pvt. Ltd.", "2025-08-01"],
      [3, "missing_pdf", "Extreme Infocom Pvt. Ltd.", "2025-09-01"],
    ]);
    expect(r.byRow.get(2)!.issues[0]!.message).toBe(
      "Invoice EIX-1001 is not on any Extreme Infocom Pvt. Ltd. statement on file",
    );
  });
});

describe("other statuses end to end", () => {
  it("unknown vendor, missing PDF, missing invoice number, unreadable cells", async () => {
    const file = await workbook({
      s: [
        PURCHASE,
        [d(2025, 8, 14), "Acme Telecom Pvt Ltd", "A-1", 100, 9, 9, 118],
        [d(2025, 8, 14), "BHARTI AIRTEL LTD", "BBL000000B000000", 100, 9, 9, 118],
        [d(2025, 8, 14), "BHARTI AIRTEL LTD", null, 100, 9, 9, 118],
        ["sometime", "BHARTI AIRTEL LTD", "BBL000000B000001", "lots", 9, 9, 118],
      ],
    });
    const pv = await preview(file);
    const { byRow } = await audit(file, { columns: pv.body.proposed });
    expect(byRow.get(2)!.status).toBe("unknown_vendor");
    expect(byRow.get(3)!.status).toBe("missing_pdf");
    expect(byRow.get(4)!.status).toBe("missing_invoice_no");
    expect(byRow.get(5)!.issues.map((i) => i.message)).toEqual([
      'Taxable amount: "lots" is not an amount',
      'Invoice date: "sometime" is not a date',
      "No Bharti Airtel Ltd bill BBL000000B000001 on file",
      "Taxable amount is blank",
    ]);
  });
});

describe("upload validation", () => {
  it("accepts .xlsx content only, whatever the file name", async () => {
    const send = (data: Buffer, name: string) =>
      post("/api/audits/preview").attach("file", data, name);
    expect((await send(Buffer.from("Invoice Date,CSIN\n"), "sheet.xlsx")).body.error.message).toBe(
      "Not an .xlsx workbook",
    );
    expect(
      (await send(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]), "old.xlsx")).body.error.message,
    ).toMatch(/old \.xls file/);
    const zip = await makeZip([["a.txt", Buffer.from("x")]]);
    expect((await send(zip, "a.xlsx")).body.error.message).toBe("Not an .xlsx workbook");
    expect((await send(Buffer.alloc(3 * 1024 * 1024), "big.xlsx")).body.error.message).toBe(
      "The file exceeds 2 MB",
    );
    expect((await post("/api/audits/preview").field("sheet", "x")).body.error.message).toBe(
      "Attach an .xlsx file",
    );
  });

  it("requires login on every audit and mapping route", async () => {
    const id = new ObjectId().toHexString();
    for (const [method, path] of [
      ["post", "/api/audits/preview"],
      ["post", "/api/audits"],
      ["get", "/api/audits"],
      ["get", `/api/audits/${id}`],
      ["get", `/api/audits/${id}/rows`],
      ["get", `/api/audits/${id}/report`],
      ["get", "/api/mappings"],
      ["post", "/api/mappings"],
    ] as const) {
      expect((await request(t.app)[method](path)).status, path).toBe(401);
    }
  });
});

describe("speed", () => {
  it("audits a 6,085-row purchase sheet in under 30 seconds", async () => {
    const vid = new ObjectId(await vendorId("Bharti Airtel Ltd"));
    const no = (i: number) => `BBL9${String(i).padStart(5, "0")}B${String(i).padStart(6, "0")}`;
    await t.db.collection<DocumentRecord>("documents").insertMany(
      Array.from({ length: 6000 }, (_, i) => ({
        sha256: createHash("sha256").update(`perf ${i}`).digest("hex"),
        filePath: "x",
        originalName: `${no(i)}.pdf`,
        sizeBytes: 1,
        uploadedAt: new Date(),
        vendorId: vid,
        vendor: "Bharti Airtel Ltd",
        docType: "invoice" as const,
        parseStatus: "ok" as const,
        invoiceNo: no(i),
        invoiceDate: "2025-08-14",
        taxable: 215100,
        cgst: 19359,
        sgst: 19359,
        igst: null,
        total: 253818,
      })),
    );
    const rows: unknown[][] = [PURCHASE];
    for (let i = 0; i < 6085; i++) {
      // Unrounded taxes, as in the real sheet; every 100th row is a rupee off the PDF.
      const amount = i % 100 === 0 ? 2152 : 2151;
      rows.push([
        d(2025, 8, 14),
        i % 2 ? "BHARTI AIRTEL LTD" : "Bharti Airtel Ltd ",
        no(i),
        amount,
        193.5900001,
        193.5899999,
        amount + 387.18,
        amount * 0.02,
        amount * 0.98 + 387.18,
        `UTR${Math.floor(i / 25)}`,
        d(2025, 9, 2),
        i % 25 ? null : 63000,
      ]);
    }
    rows.push([null, "total", null, 1, 1, 1, 1, 1, 1, null, null, 1]);
    const file = await workbook({ "purchase 25-26": rows });
    const pv = await preview(file);
    const started = performance.now();
    const r = await audit(file, { columns: pv.body.proposed });
    const seconds = (performance.now() - started) / 1000;
    console.log(
      `6,085-row audit: ${seconds.toFixed(1)} s end to end (engine ${(r.run.durationMs! / 1000).toFixed(1)} s)`,
    );
    expect(seconds).toBeLessThan(30);
    // Rows 6000+ have no PDF; rows 0, 100, � 5900 differ by a rupee. Airtel bills of that date
    // stored by earlier tests (the samples) are not in this sheet, so they are extras.
    const others = await t.db
      .collection<DocumentRecord>("documents")
      .countDocuments({ vendorId: vid, invoiceDate: "2025-08-14", invoiceNo: { $not: /^BBL9/ } });
    expect(r.run.counts).toEqual({
      found: 5940,
      amount_mismatch: 60,
      missing_pdf: 85,
      ...(others && { extra_on_file: others }),
    });
    expect(r.run.skipped).toEqual([{ rowNo: 6087, reason: "Totals row" }]);
  });
});
