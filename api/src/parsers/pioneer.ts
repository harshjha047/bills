import type { Parser } from "./types.js";
import { AMOUNT, GSTIN, dayFirstDate, match, toPaise } from "./util.js";

const A = `(${AMOUNT})`;
const DATE = String.raw`\d{1,2}-[A-Za-z]{3}-\d{2,4}`;
const TAX_LINE = new RegExp(String.raw`^(.+?)\s+${A}$`);

/** Pioneer Elabs Limited - ISP: one-page invoices such as WBAUG25028 (state, month, year, number). */
export const pioneer: Parser = {
  vendor: {
    name: "Pioneer Elabs Limited",
    aliases: [
      "PIONEER ELABS LIMITED",
      "Pioneer Elabs Limited",
      "Pioneer Elabs Ltd",
      "PIONEER ELABS LTD",
      "PIONEER ELABS LIMITED - ISP",
    ],
  },

  detect: (text) => /PIONEER ELABS/i.test(text) || text.includes("AACCP0461F"),

  parse(text) {
    if (/^Invoice No\.\s+Dated\s*$/m.test(text)) return parseTally(text);
    const warnings: string[] = [];
    const errors: string[] = [];
    const lines = text.split(/\n|\f/).map((l) => l.trim());
    const date = (label: string) => {
      const raw = match(text, new RegExp(String.raw`${label}\s*:\s*(${DATE})`));
      return raw ? dayFirstDate(raw) : null;
    };
    const amountAfter = (label: RegExp) => {
      const m = new RegExp(String.raw`${label.source}\s+${A}`, "m").exec(text);
      return m ? toPaise(m[1]!) : null;
    };

    // Everything between "Subtotal" and "Total" is a tax line. Only CGST, SGST/UTGST and IGST are understood;
    // anything else goes to review rather than being guessed.
    const taxes = { cgst: 0, sgst: 0, igst: 0 };
    let taxLines = 0;
    const start = lines.findIndex((l) => /^Subtotal\b/i.test(l));
    const end = lines.findIndex((l, i) => i > start && /^Total\s/i.test(l));
    for (const line of start >= 0 && end > start ? lines.slice(start + 1, end) : []) {
      const m = TAX_LINE.exec(line);
      const kind = m && /^(CGST|SGST|UTGST|IGST)\b/i.exec(m[1]!)?.[1]!.toUpperCase();
      if (!m || !kind) {
        errors.push(`Unrecognised line between Subtotal and Total: "${line}"`);
        continue;
      }
      taxLines++;
      taxes[kind === "IGST" ? "igst" : kind === "CGST" ? "cgst" : "sgst"] += toPaise(m[2]!)!;
    }
    if (start >= 0 && !taxLines)
      errors.push("No tax line (CGST, SGST or IGST) between Subtotal and Total");

    // The single description line: "Internet Access Services … ( SAC.998422 )  9,392.37" and the line after it.
    const descIdx = lines.findIndex((l) => /\(\s*SAC\.?\s*\d+\s*\)/i.test(l));
    const descMatch =
      descIdx >= 0 ? new RegExp(String.raw`^(.*?)\s+${A}$`).exec(lines[descIdx]!) : null;
    const detail = descIdx >= 0 ? (lines[descIdx + 1] ?? "") : "";
    const period = /(\d{1,2}[-.]\d{1,2}[-.]\d{2,4})\s+to\s+(\d{1,2}[-.]\d{1,2}[-.]\d{2,4})/i.exec(
      detail,
    );
    const lineItems = descMatch
      ? [
          {
            description:
              `${descMatch[1]!.trim()} ${detail.startsWith("Subtotal") ? "" : detail}`.trim(),
            bandwidth: match(detail, /(\d+(?:\.\d+)?\s*[KMG]bps)/i),
            periodFrom: period ? dayFirstDate(period[1]!) : null,
            periodTo: period ? dayFirstDate(period[2]!) : null,
            currentCharge: toPaise(descMatch[2]!),
          },
        ]
      : [];
    if (!lineItems.length) warnings.push("The description line could not be read");

    const gstin = (re: RegExp) => {
      const v = match(text, re);
      return v && GSTIN.test(v) ? v : null;
    };
    const taxable = amountAfter(/Subtotal \(Excl\. of Taxes\)/);
    if (lineItems[0] && taxable !== null && lineItems[0].currentCharge !== taxable) {
      warnings.push("The description amount differs from the subtotal");
    }
    const found = taxLines > 0;
    return {
      vendor: pioneer.vendor.name,
      docType: "invoice",
      invoiceNo: match(text, /Invoice\s*:\s*([A-Z0-9]+)/),
      invoiceDate: date("Date of Invoice"),
      dueDate: date("Due Date"),
      taxable,
      cgst: found ? taxes.cgst : null,
      sgst: found ? taxes.sgst : null,
      igst: found ? taxes.igst : null,
      totalTax: found ? taxes.cgst + taxes.sgst + taxes.igst : null,
      total: amountAfter(/^Total/),
      customerGstin: gstin(/GST No\.\s*:\s*(\w{15})/),
      vendorGstin: gstin(/GSTIN\/UIN\s*:\s*(\w{15})/),
      placeOfSupply: null,
      bankRef: null,
      lineItems,
      warnings,
      errors,
    };
  },
};

const GSTIN_IN_TEXT = /\b(\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d])\b/g;

/**
 * The Tally "Tax Invoice" layout (from Aug 2025 for some branches, and all of FY 2026-27): the number and
 * date sit at the end of an address line under "Invoice No.  Dated", items are numbered lines with the SAC,
 * tax lines read "CGST Output 9% WB  9 %  6,750.00", and the total is "Rs. 88,500.00" under "Total".
 */
function parseTally(text: string) {
  const warnings: string[] = [];
  const errors: string[] = [];
  const lines = text.split(/\n|\f/).map((l) => l.trim());
  const head = lines.findIndex((l) => /^Invoice No\.\s+Dated$/.test(l));
  const idLine = lines
    .slice(head + 1, head + 5)
    .map((l) => new RegExp(String.raw`\s([A-Z]{2}[A-Z]{3}\d{5})\s+(${DATE})$`).exec(l))
    .find(Boolean);

  const itemRe = new RegExp(String.raw`^\d+\s+(.*\(\s*SAC\.?\s*\d+\s*\).*?)\s+${A}$`);
  const taxRe = new RegExp(String.raw`^(CGST|SGST|UTGST|IGST)\b.*\s${A}$`, "i");
  const totalIdx = lines.findIndex((l) => /^Total\b/.test(l));
  const lineItems = [];
  const taxes = { cgst: 0, sgst: 0, igst: 0 };
  let taxLines = 0;
  for (const [i, line] of lines.entries()) {
    if (totalIdx >= 0 && i >= totalIdx) break;
    const item = itemRe.exec(line);
    if (item) {
      const detail = lines.slice(i + 1, i + 4).join(" ");
      const period = /(\d{1,2}[-.]\d{1,2}[-.]\d{2,4})\s+to\s+(\d{1,2}[-.]\d{1,2}[-.]\d{2,4})/i.exec(
        detail,
      );
      lineItems.push({
        description: item[1]!.replace(/\s+\d{6}$/, "").trim(), // drop the HSN/SAC column
        bandwidth: match(detail, /Bandwidth:\s*(\S+)/i),
        periodFrom: period ? dayFirstDate(period[1]!) : null,
        periodTo: period ? dayFirstDate(period[2]!) : null,
        currentCharge: toPaise(item[2]!),
      });
      continue;
    }
    const tax = taxRe.exec(line);
    if (tax) {
      const kind = tax[1]!.toUpperCase();
      taxes[kind === "IGST" ? "igst" : kind === "CGST" ? "cgst" : "sgst"] += toPaise(tax[2]!)!;
      taxLines++;
    }
  }
  if (!lineItems.length) errors.push("No line items could be read");
  const totalRaw = /^Total\b(?:\s+Rs\.)?\s*(?:\n\s*Rs\.)?\s*(-?[\d,]+\.\d{2})\s*$/m.exec(text)?.[1];
  const gstins = [...text.matchAll(GSTIN_IN_TEXT)].map((m) => m[1]!);
  const found = taxLines > 0;
  return {
    vendor: pioneer.vendor.name,
    docType: "invoice" as const,
    invoiceNo: idLine?.[1] ?? null,
    invoiceDate: idLine ? dayFirstDate(idLine[2]!) : null,
    dueDate: null, // printed as "10th of Every Month", not a date
    taxable: lineItems.length ? lineItems.reduce((s, l) => s + (l.currentCharge ?? 0), 0) : null,
    cgst: found ? taxes.cgst : null,
    sgst: found ? taxes.sgst : null,
    igst: found ? taxes.igst : null,
    totalTax: found ? taxes.cgst + taxes.sgst + taxes.igst : null,
    total: totalRaw ? toPaise(totalRaw) : null,
    customerGstin: gstins.find((g) => !g.includes("AACCP0461F")) ?? null,
    vendorGstin: gstins.find((g) => g.includes("AACCP0461F")) ?? null,
    placeOfSupply: null,
    bankRef: null,
    lineItems,
    warnings,
    errors,
  };
}
