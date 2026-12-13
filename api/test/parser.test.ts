import { describe, expect, it } from "vitest";
import { analyzePdf, billNoFromFilename, validate } from "../src/analyze.js";
import { airtel } from "../src/parsers/airtel.js";
import { findParser } from "../src/parsers/index.js";
import { toIsoDate, toPaise } from "../src/parsers/util.js";
import { fixture, hasFixtures, makePdf } from "./helpers.js";

const analyze = async (billNo: string) => {
  const f = fixture(billNo);
  return analyzePdf(new Uint8Array(f.data), f.name);
};

describe("money and dates", () => {
  it("converts rupees to integer paise without floats", () => {
    expect(toPaise("2,538.18")).toBe(253818);
    expect(toPaise("-1,318.35")).toBe(-131835);
    expect(toPaise("1,23,456.7")).toBe(12345670);
    expect(toPaise("2538")).toBe(253800);
    expect(toPaise("0.29")).toBe(29); // 0.29 * 100 is 28.999… in floating point
    expect(toPaise("12.345")).toBeNull();
    expect(toPaise("abc")).toBeNull();
  });

  it("converts bill dates to ISO and rejects impossible ones", () => {
    expect(toIsoDate("14-AUG-2025")).toBe("2025-08-14");
    expect(toIsoDate("01-Sep-2025")).toBe("2025-09-01");
    expect(toIsoDate("31-FEB-2025")).toBeNull();
  });

  it("reads the bill number from Airtel file names", () => {
    expect(billNoFromFilename("21-100210353-BBL212608B008417-BW-14-Aug-2025.pdf")).toBe(
      "BBL212608B008417",
    );
    expect(billNoFromFilename("21-100209745-BBL272608C009451-BWCN-14-Aug-2025.pdf")).toBe(
      "BBL272608C009451",
    );
    expect(billNoFromFilename("scan 001.pdf")).toBeNull();
  });
});

describe.skipIf(!hasFixtures)("Airtel fixture bills", () => {
  const same = {
    invoiceDate: "2025-08-14",
    taxable: 215100,
    cgst: 19359,
    sgst: 19359,
    total: 253818,
  };

  it("BBL212608B008417", async () => {
    const a = await analyze("BBL212608B008417");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      ...same,
      invoiceNo: "BBL212608B008417",
      docType: "invoice",
      customerGstin: null,
    });
  });

  it("BBL232608B010279", async () => {
    const a = await analyze("BBL232608B010279");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      ...same,
      invoiceNo: "BBL232608B010279",
      placeOfSupply: "Madhya Pradesh",
    });
  });

  it("BBL192608B016610", async () => {
    const a = await analyze("BBL192608B016610");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      ...same,
      invoiceNo: "BBL192608B016610",
      customerGstin: "19AAFCF5653C1ZO",
      placeOfSupply: "West Bengal",
    });
  });

  it("BBL272608B054636 with three line items", async () => {
    const a = await analyze("BBL272608B054636");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({ taxable: 774359, cgst: 69692, sgst: 69692, total: 913743 });
    expect(a.parsed!.lineItems).toHaveLength(3);
    expect(a.parsed!.lineItems[1]).toMatchObject({
      lsi: "250205100141864",
      bandwidth: "80 Mbps",
      periodFrom: "2025-09-01",
      periodTo: "2025-09-30",
      currentCharge: 344159,
      cgst: 30974,
      sgst: 30974,
      igst: 0,
    });
    expect(a.parsed!.warnings).toEqual([]); // line items add up to the subtotal
  });

  it("BBL272608C009451 credit note keeps negative amounts", async () => {
    const a = await analyze("BBL272608C009451");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed).toMatchObject({
      docType: "credit_note",
      invoiceNo: "BBL272608C009451",
      taxable: -131835,
      cgst: -11865,
      sgst: -11865,
      total: -155565,
    });
  });

  it("keeps the extracted text and the bank reference", async () => {
    const a = await analyze("BBL212608B008417");
    expect(a.rawText).toContain("Bill no");
    expect(a.parsed!.bankRef).toBe("ASCLSC0000008045");
  });

  it("sends a bill whose amounts do not add up to needs_review, with the reason", async () => {
    const text = (await analyze("BBL212608B008417")).rawText.replace(
      "Total (INR)  2,538.18",
      "Total (INR)  2,539.18",
    );
    const parsed = airtel.parse(text);
    const errors = validate(parsed);
    expect(errors).toEqual([expect.stringMatching(/do not add up.*2538\.18.*2539\.18/)]);
  });

  it("treats a missing mandatory value as an error instead of guessing", async () => {
    const text = (await analyze("BBL212608B008417")).rawText.replace(/Sub-Total\s+2,151\.00/, "");
    expect(validate(airtel.parse(text))).toContain("Missing taxable amount (sub-total) on page 1");
  });

  it("warns when the file name's bill number differs", async () => {
    const f = fixture("BBL212608B008417");
    const a = await analyzePdf(new Uint8Array(f.data), "21-1-BBL999999B000001-BW-14-Aug-2025.pdf");
    expect(a.parseStatus).toBe("ok");
    expect(a.parsed!.warnings).toEqual([
      expect.stringMatching(/BBL999999B000001.*BBL212608B008417/),
    ]);
  });
});

describe("documents that cannot be parsed", () => {
  it("unknown vendor goes to needs_review", async () => {
    const a = await analyzePdf(
      new Uint8Array(makePdf("Tax Invoice from Some Other Telecom Ltd")),
      "x.pdf",
    );
    expect(a).toMatchObject({ parseStatus: "needs_review", parseErrors: ["unknown vendor"] });
    expect(a.rawText).toContain("Some Other Telecom");
  });

  it("a PDF without a text layer fails with a reason", async () => {
    const a = await analyzePdf(new Uint8Array(makePdf(null)), "scan.pdf");
    expect(a.parseStatus).toBe("failed");
    expect(a.parseErrors[0]).toMatch(/no text layer/);
  });

  it("an unreadable PDF fails with a reason", async () => {
    const a = await analyzePdf(new Uint8Array(Buffer.from("%PDF-1.4\ngarbage")), "bad.pdf");
    expect(a.parseStatus).toBe("failed");
    expect(a.parseErrors[0]).toMatch(/could not be read/);
  });

  it("detects Airtel by name or PAN only", () => {
    expect(findParser("... Bharti Airtel Ltd ...")).toBe(airtel);
    expect(findParser("PAN: AAACB2894G")).toBe(airtel);
    expect(findParser("Vodafone Idea Ltd")).toBeNull();
  });
});
