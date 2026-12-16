// Phase 5 parser fixes, each pinned with a small synthetic text in the layout the real bills showed.
// Names, addresses and customer GSTINs are made up; no real bill text is used.
import { describe, expect, it } from "vitest";
import { validate } from "../src/analyze.js";
import { ctrls, paiseRounded } from "../src/parsers/ctrls.js";
import { pioneer } from "../src/parsers/pioneer.js";
import type { Layout } from "../src/pdf-text.js";

const noLayout = undefined as unknown as Layout;
const CUSTOMER = "07AAAAA0000A1Z5";

describe("Pioneer Tally 'Tax Invoice' layout (130 bills needed review)", () => {
  const tally = (body: string) =>
    [
      "Tax Invoice",
      "Invoice No.  Dated",
      "Pioneer Elabs Limited",
      "5th Floor Example Road,  WBOCT26035  5-Oct-26",
      "GSTIN/UIN : 19AACCP0461F1ZN",
      "GSTIN/UIN: 36AACCP0461F1ZR",
      "Buyer (Bill to)",
      "EXAMPLE CUSTOMER PVT LTD",
      `GSTIN/UIN  : ${CUSTOMER}`,
      "Sl  Particulars  HSN/SAC  Quantity  Rate  per  Amount",
      body,
      "Total",
    ].join("\n");

  it("reads several items with CGST and SGST, and the total under 'Total'", () => {
    const d = pioneer.parse(
      tally(
        [
          "1  Internet Access Services in Wired and Wireless Mode ( SAC.998422 )  998422  22,000.00",
          "Bandwidth:1000Mbps",
          "Period:01-10-26 to 31-10-26",
          "2  Internet Access Services in Wired and Wireless Mode ( SAC.998422 )  998422  22,000.00",
          "CGST Output 9% WB  9 %  3,960.00",
          "SGST Output 9% WB  9 %  3,960.00",
        ].join("\n"),
      ) + "\nRs. 51,920.00",
      noLayout,
    );
    expect(d).toMatchObject({
      invoiceNo: "WBOCT26035",
      invoiceDate: "2026-10-05",
      taxable: 4400000,
      cgst: 396000,
      sgst: 396000,
      igst: 0,
      total: 5192000,
      customerGstin: CUSTOMER,
      vendorGstin: "19AACCP0461F1ZN",
    });
    expect(d.lineItems[0]).toMatchObject({ periodFrom: "2026-10-01", periodTo: "2026-10-31" });
    expect(validate(d)).toEqual([]);
  });

  it("still sends a bill without any tax line to review", () => {
    const d = pioneer.parse(
      tally("1  Internet Access Services ( SAC.998422 )  25,000.00") + "\nRs. 25,000.00",
      noLayout,
    );
    expect(validate(d)).toContain("No CGST, SGST or IGST amount on page 1");
  });
});

const ctrlsInvoice = (row: string, extra = "") =>
  [
    "Original",
    "Invoice No:  10018225",
    "Invoice Date:  31-12-2025",
    "Tax Invoice",
    "Due Date:  30-01-2026",
    "GSTN : 19AADCC1951A1Z4",
    `GSTN : ${CUSTOMER}  PAN  : AADCC1951A`,
    "S.No  Description",
    row,
    extra,
    "Subtotal:  12,000.00",
    "CGST 9%  1,080.00",
    "SGST 9%  1,080.00",
    "Total  14,160.00",
  ].join("\n");

describe("Ctrl S layouts (20 bills needed review)", () => {
  it("reads rows without quantity and unit price columns (from Oct 2025)", () => {
    const d = ctrls.parse(
      ctrlsInvoice("1  Fiber Cross Connect  Quarterly  01-11-2025  12,000.00", "31-01-2026"),
      noLayout,
    );
    expect(d.errors).toEqual([]);
    expect(d.lineItems).toEqual([
      expect.objectContaining({
        periodFrom: "2025-11-01",
        periodTo: "2026-01-31",
        qty: null,
        currentCharge: 1200000,
      }),
    ]);
    expect(validate(d)).toEqual([]);
  });

  it("reads one-time charges, which have no frequency and a 00-00-0000 period", () => {
    const d = ctrls.parse(
      ctrlsInvoice(
        "1  Fiber CrossConnect(Example-Hall)-OTC  00-00-0000  1.000  12,000.00  12,000.00",
      ),
      noLayout,
    );
    expect(d.errors).toEqual([]);
    expect(d.lineItems[0]).toMatchObject({ periodFrom: null, qty: 1, currentCharge: 1200000 });
  });

  it("still reads the original layout with quantity and unit price", () => {
    const d = ctrls.parse(
      ctrlsInvoice("1  Fiber Cross Connect  Quarterly  01-07-2025  1.000  12,000.00  12,000.00"),
      noLayout,
    );
    expect(d.lineItems[0]).toMatchObject({ qty: 1, unitPrice: 1200000, currentCharge: 1200000 });
  });

  it("reads the customer-portal invoice, whose taxes have three decimals", () => {
    const text = [
      "Invoice: C00100001",
      "Tax Invoice",
      "Invoice Date: 01-Apr-2025  Due Date: 15-Apr-2025  Status: Unpaid",
      "Bill to:  From:",
      "EXAMPLE CUSTOMER PVT LTD  CtrlS Datacenters Limited",
      "Mobile : 9000000000  GSTN : 27AADCC1951A1Z7",
      `GSTN: ${CUSTOMER}  PAN :AADCC1951A`,
      "SNo  Description  Supply  Frequency  Period  Price",
      "01-Apr-2025",
      "1  with Bundled Power  MAHARASHTRA  Quaterly  36,291.75",
      "30-Jun-2025",
      "2  PO No : PO/EXAMPLE/01  MAHARASHTRA  Quaterly  44,593.77",
      "Sub Total :  80,885.52",
      "CGST(9%) :  7279.695",
      "SGST(9%) :  7279.695",
      "Total (INR) :  95,444.91",
    ].join("\n");
    const d = ctrls.parse(text, noLayout);
    expect(d).toMatchObject({
      invoiceNo: "C00100001",
      invoiceDate: "2025-04-01",
      dueDate: "2025-04-15",
      taxable: 8088552,
      cgst: 727970,
      sgst: 727970,
      total: 9544491,
      customerGstin: CUSTOMER,
      vendorGstin: "27AADCC1951A1Z7",
    });
    expect(d.lineItems).toHaveLength(2);
    expect(d.errors).toEqual([]);
    expect(validate(d)).toEqual([]); // 1 paisa of rounding is inside the 5 paise tolerance
    expect(paiseRounded("7279.695")).toBe(727970);
    expect(paiseRounded("-1,000.004")).toBe(-100000);
  });
});
