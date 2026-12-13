import ExcelJS from "exceljs";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkRow,
  statusOf,
  type PdfValues,
  type RowContext,
  type SheetValues,
  type Tolerances,
} from "../src/audit-checks.js";
import { amountCell, dateCell, fingerprint, readSheet } from "../src/excel.js";
import { isKnownHeader, mappingProblems, proposeMapping } from "../src/mapping.js";
import { vendorKey } from "../src/vendors.js";

const tol: Tolerances = { amountPaise: 5, tdsPaise: 100, dateDays: 0 };
const airtel = { name: "Bharti Airtel Ltd", hasParser: true, tdsRate: 0.02 };

/** A clean row matching `pdf()`: taxable 2,151.00 + 9% + 9% = 2,538.18, TDS 2%. */
const sheet = (o: Partial<SheetValues> = {}): SheetValues => ({
  invoiceDate: "2025-08-14",
  vendor: "BHARTI AIRTEL LTD",
  invoiceNo: "BBL212608B008417",
  taxable: 215100,
  cgst: 19359,
  sgst: 19359,
  igst: null,
  total: 253818,
  tds: 4302,
  totalPaid: 249516,
  bankRef: "UTR1",
  bankDate: null,
  bankAmount: null,
  ...o,
});
const pdf = (o: Partial<PdfValues> = {}): PdfValues => ({
  documentId: "a".repeat(24),
  originalName: "bill.pdf",
  invoiceNo: "BBL212608B008417",
  invoiceDate: "2025-08-14",
  docType: "invoice",
  taxable: 215100,
  cgst: 19359,
  sgst: 19359,
  igst: null,
  total: 253818,
  parseStatus: "ok",
  parseErrors: [],
  ...o,
});
const ctx = (o: Partial<RowContext> = {}): RowContext => ({
  vendor: airtel,
  doc: pdf(),
  duplicateRows: [],
  readErrors: [],
  tolerances: tol,
  ...o,
});
const run = (s: SheetValues, c: RowContext) => {
  const issues = checkRow(s, c);
  return { status: statusOf(issues), codes: issues.map((i) => i.code), issues };
};

describe("one rule at a time", () => {
  it("found: everything agrees", () => {
    expect(run(sheet(), ctx())).toEqual({ status: "found", codes: [], issues: [] });
  });

  it("unknown_vendor", () => {
    const r = run(sheet({ vendor: "Acme Telecom" }), ctx({ vendor: null, doc: null }));
    expect(r.status).toBe("unknown_vendor");
    expect(r.issues[0]!.message).toBe('Vendor "Acme Telecom" is not in the vendor list');
  });

  it("vendor_not_supported says the PDF cannot be checked, and is not missing_pdf", () => {
    const r = run(
      sheet(),
      ctx({
        vendor: { name: "Pioneer Elabs Limited", hasParser: false, tdsRate: 0.02 },
        doc: null,
      }),
    );
    expect(r.codes).toEqual(["vendor_not_supported"]);
    expect(r.issues[0]!.message).toMatch(/cannot be read yet.*not checked against a PDF/);
  });

  it("missing_pdf", () => {
    const r = run(sheet(), ctx({ doc: null }));
    expect(r.status).toBe("missing_pdf");
    expect(r.issues[0]!.message).toBe("No Bharti Airtel Ltd bill BBL212608B008417 on file");
  });

  it("amount_mismatch stores both values and the difference", () => {
    const r = run(
      sheet({
        taxable: 774300,
        cgst: 69687,
        sgst: 69687,
        total: 913674,
        tds: 15486,
        totalPaid: 898188,
      }),
      ctx({ doc: pdf({ taxable: 774359, cgst: 69692, sgst: 69692, total: 913743 }) }),
    );
    expect(r.status).toBe("amount_mismatch");
    expect(r.issues.map((i) => [i.field, i.sheet, i.pdf, i.diff])).toEqual([
      ["taxable", 774300, 774359, 59],
      ["total", 913674, 913743, 69],
    ]); // CGST/SGST differ by exactly 5 paise: within tolerance
    expect(r.issues[0]!.message).toBe(
      "Taxable differs: sheet 7,743.00, PDF 7,743.59, difference 0.59",
    );
  });

  it("amount tolerance is inclusive at 5 paise", () => {
    expect(
      run(sheet({ total: 253813, totalPaid: 249511, taxable: 215095 }), ctx()).codes,
    ).not.toContain("amount_mismatch");
    expect(
      run(sheet({ taxable: 215094, total: 253812, totalPaid: 249510 }), ctx()).codes,
    ).toContain("amount_mismatch");
  });

  it("tax_type_mismatch replaces per-tax differences", () => {
    const r = run(sheet(), ctx({ doc: pdf({ cgst: null, sgst: null, igst: 38718 }) }));
    expect(r.codes).toEqual(["tax_type_mismatch"]);
    expect(r.issues[0]!.message).toBe("Tax type differs: sheet has CGST+SGST, PDF has IGST");
  });

  it("date_mismatch respects the day tolerance", () => {
    const off = ctx({ doc: pdf({ invoiceDate: "2025-08-15" }) });
    expect(run(sheet(), off).issues[0]!.message).toBe(
      "Invoice date differs: sheet 14 Aug 2025, PDF 15 Aug 2025 (1 day)",
    );
    expect(run(sheet(), { ...off, tolerances: { ...tol, dateDays: 1 } }).status).toBe("found");
  });

  it("duplicate names the other rows", () => {
    const r = run(sheet(), ctx({ duplicateRows: [7, 9] }));
    expect(r.status).toBe("duplicate");
    expect(r.issues[0]!.message).toBe("Invoice BBL212608B008417 also appears on rows 7, 9");
  });

  it("arithmetic_error: taxes don't add up, total paid is wrong, or a required amount is blank", () => {
    expect(
      run(sheet({ total: 253900, totalPaid: 249598 }), ctx({ doc: pdf({ total: 253900 }) }))
        .issues[0]!.message,
    ).toBe("Taxable + taxes = 2,538.18, but Total is 2,539.00 (difference 0.82)");
    expect(run(sheet({ totalPaid: 250000 }), ctx()).issues[0]!.message).toBe(
      "Total − TDS = 2,495.16, but Total paid is 2,500.00 (difference 4.84)",
    );
    expect(
      run(sheet({ total: null, totalPaid: null }), ctx()).issues.map((i) => i.message),
    ).toEqual(["Total is blank"]);
  });

  it("tds_mismatch beyond the TDS tolerance only", () => {
    expect(run(sheet({ tds: 4402, totalPaid: 249416 }), ctx()).status).toBe("found"); // ₹1.00 off: allowed
    const r = run(sheet({ tds: 4403, totalPaid: 249415 }), ctx());
    expect(r.status).toBe("tds_mismatch");
    expect(r.issues[0]!.message).toBe(
      "TDS differs: sheet 44.03, expected 2% of taxable = 43.02 (difference 1.01)",
    );
    expect(run(sheet({ tds: null, totalPaid: null }), ctx()).status).toBe("found"); // no TDS column: not checked
  });

  it("missing_invoice_no", () => {
    const r = run(sheet({ invoiceNo: null }), ctx({ doc: null }));
    expect(r.codes).toEqual(["missing_invoice_no"]);
  });

  it("doc_needs_review is a warning that leaves the row found", () => {
    const r = run(
      sheet(),
      ctx({ doc: pdf({ parseStatus: "needs_review", parseErrors: ["Amounts do not add up"] }) }),
    );
    expect(r.status).toBe("found");
    expect(r.issues[0]!.message).toBe(
      'The matched PDF is marked "needs review": Amounts do not add up',
    );
  });

  it("credit notes compare negative amounts", () => {
    const cn = { taxable: -131835, cgst: -11865, sgst: -11865, total: -155565 };
    expect(run(sheet({ ...cn, tds: null, totalPaid: null }), ctx({ doc: pdf(cn) })).status).toBe(
      "found",
    );
  });
});

describe("several issues on one row", () => {
  it("keeps them all and takes the most serious as the status", () => {
    const r = run(
      sheet({ taxable: 215000, total: 253818, tds: 5000, totalPaid: 248818 }),
      ctx({ doc: pdf({ invoiceDate: "2025-08-20" }), duplicateRows: [3] }),
    );
    expect(r.codes).toEqual([
      "amount_mismatch",
      "date_mismatch",
      "duplicate",
      "arithmetic_error",
      "tds_mismatch",
    ]);
    expect(r.status).toBe("amount_mismatch");
  });

  it("vendor_not_supported outranks duplicate, and both are listed", () => {
    const r = run(
      sheet(),
      ctx({
        vendor: { name: "Pioneer Elabs Limited", hasParser: false, tdsRate: 0.02 },
        doc: null,
        duplicateRows: [8],
      }),
    );
    expect(r).toMatchObject({
      status: "vendor_not_supported",
      codes: ["vendor_not_supported", "duplicate"],
    });
  });

  it("follows the documented order", () => {
    expect(
      statusOf([
        { code: "tds_mismatch", message: "" },
        { code: "missing_invoice_no", message: "" },
      ]),
    ).toBe("tds_mismatch");
    expect(
      statusOf([
        { code: "duplicate", message: "" },
        { code: "missing_pdf", message: "" },
      ]),
    ).toBe("missing_pdf");
  });
});

describe("reading cells", () => {
  it("rounds amounts to the nearest paisa without float errors; blank is not zero", () => {
    expect(amountCell(493.6545).value).toBe(49365);
    expect(amountCell(493.655).value).toBe(49366);
    expect(amountCell(1.005).value).toBe(101);
    expect(amountCell(-1318.35).value).toBe(-131835);
    expect(amountCell("2,538.18").value).toBe(253818);
    expect(amountCell("(1,234.50)").value).toBe(-123450);
    expect(amountCell("₹ 9,136.74").value).toBe(913674);
    expect(amountCell(null)).toEqual({ value: null });
    expect(amountCell("abc")).toEqual({ value: null, error: '"abc" is not an amount' });
  });

  const zones = ["Asia/Kolkata", "America/Los_Angeles", "Pacific/Kiritimati"];
  const savedTz = process.env.TZ;
  afterEach(() => void (process.env.TZ = savedTz));

  it.each(zones)("reads dates as calendar dates in any time zone (%s)", (tz) => {
    process.env.TZ = tz;
    expect(dateCell(new Date(Date.UTC(2025, 7, 14))).value).toBe("2025-08-14"); // how exceljs gives date cells
    expect(dateCell(45883).value).toBe("2025-08-14"); // Excel serial number
    expect(dateCell("14-08-2025").value).toBe("2025-08-14");
    expect(dateCell("14/08/25").value).toBe("2025-08-14");
    expect(dateCell("2025-08-14").value).toBe("2025-08-14");
    expect(dateCell("14-Aug-2025").value).toBe("2025-08-14");
    expect(dateCell("31-02-2025").error).toBe('"31-02-2025" is not a date');
  });
});

describe("headers and mapping", () => {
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

  function sheetWith(rows: unknown[][]) {
    const ws = new ExcelJS.Workbook().addWorksheet("s");
    for (const r of rows) ws.addRow(r);
    return ws;
  }

  it("finds the header row below title rows and normalises trailing spaces and case", () => {
    const s = readSheet(
      sheetWith([
        ["Purchase register 2025-26"],
        [],
        PURCHASE,
        [new Date(Date.UTC(2025, 7, 14)), "X"],
      ]),
      isKnownHeader,
      100,
    )!;
    expect(s.headerRow).toBe(3);
    expect(s.headers.map((h) => h.key)).toEqual([
      "invoice date",
      "particulars",
      "csin",
      "amount",
      "cgst",
      "sgst",
      "total",
      "tds",
      "total paid",
      "bank refe",
      "bank date",
      "amount#2",
    ]);
    expect(s.headers[8]!.label).toBe("TOTAL PAID "); // original kept for the report
    expect(s.rows.map((r) => r.rowNo)).toEqual([4]);
  });

  it("proposes the purchase-sheet mapping from synonyms", () => {
    const s = readSheet(sheetWith([PURCHASE]), isKnownHeader, 100)!;
    expect(proposeMapping(s.headers)).toEqual({
      invoiceDate: "invoice date",
      vendor: "particulars",
      invoiceNo: "csin",
      taxable: "amount",
      cgst: "cgst",
      sgst: "sgst",
      total: "total",
      tds: "tds",
      totalPaid: "total paid",
      bankRef: "bank refe",
      bankDate: "bank date",
      bankAmount: "amount#2",
    });
  });

  it("proposes the Extreme IX mapping, which needs a fixed vendor", () => {
    const s = readSheet(
      sheetWith([["ID", "Issue Date", "Due Date", "Amount", "Outstanding", "Details", "Status"]]),
      isKnownHeader,
      100,
    )!;
    const map = proposeMapping(s.headers);
    expect(map).toEqual({
      invoiceDate: "issue date",
      invoiceNo: "id",
      taxable: "amount",
      total: "amount",
    });
    expect(mappingProblems(map, null, s.headers)).toEqual([
      "Choose a vendor column, or one vendor for the whole sheet",
    ]);
    expect(mappingProblems(map, "a".repeat(24), s.headers)).toEqual([]);
  });

  it("fingerprints the set of headers, not their order or spacing", () => {
    const a = readSheet(sheetWith([PURCHASE]), isKnownHeader, 100)!;
    const b = readSheet(
      sheetWith([[...PURCHASE].reverse().map((h) => ` ${h.toLowerCase()}`)]),
      isKnownHeader,
      100,
    )!;
    const c = readSheet(sheetWith([PURCHASE.slice(0, -1)]), isKnownHeader, 100)!;
    expect(fingerprint(a.headers)).toBe(fingerprint(b.headers));
    expect(fingerprint(a.headers)).not.toBe(fingerprint(c.headers));
  });

  it("matches vendor spellings", () => {
    for (const v of [
      "BHARTI AIRTEL LTD",
      "Bharti Airtel Ltd",
      "Bharti Airtel Ltd ",
      "Bharti Airtel Limited.",
    ]) {
      expect(vendorKey(v)).toBe("bharti airtel ltd");
    }
  });
});
