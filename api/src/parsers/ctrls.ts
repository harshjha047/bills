import type { LineItem, Parser } from "./types.js";
import { AMOUNT, GSTIN, dayFirstDate, match, titleCase, toPaise } from "./util.js";

const A = `(${AMOUNT})`;
const DMY = String.raw`\d{2}-\d{2}-\d{4}`;
// "1  Fiber Cross Connect  Quarterly  01-07-2025  1.000  16,500.00  16,500.00"; from Oct 2025 the
// quantity and unit price columns are gone: "1  Fiber Cross Connect  Quarterly  01-11-2025  12,000.00".
// One-time charges have no frequency and a "00-00-0000" period (read as no date).
const ROW = new RegExp(
  String.raw`^(\d{1,3})\s+(.+?)(?:\s+([A-Za-z][A-Za-z-]*))?\s+(${DMY})(?:\s+([\d,]+(?:\.\d+)?)\s+${A})?\s+${A}$`,
);
const CTRLS_PAN = "AADCC1951A";

/** Lines after a row that belong to its description (not dates, SC/PO numbers or the "(Advance)" note). */
function descriptionTail(lines: string[]) {
  return lines
    .filter(
      (l) => !new RegExp(`^${DMY}$`).test(l) && !/^(SC No|PO No)\b/i.test(l) && !/^\(.*\)$/.test(l),
    )
    .map((l) => l.replace(/\s{2,}\(.*?\)$/, "").trim())
    .filter(Boolean);
}

/** Ctrl S Datacenters tax invoices: one or two pages (page 2 repeats the header and holds the bank details). */
export const ctrls: Parser = {
  vendor: {
    name: "Ctrl S Datacenters Limited",
    aliases: [
      "CTRL S DATACENTERS LIMITED",
      "Ctrl S Datacenters Ltd",
      "CtrlS",
      "Ctrl S",
      "CTRLS DATACENTERS LTD",
    ],
  },

  detect: (text) => /Ctrl\s?S Datacenters/i.test(text) || text.includes(CTRLS_PAN),

  parse(text) {
    if (/^Invoice:\s*C+\d+/m.test(text)) return parseDigi(text);
    const warnings: string[] = [];
    const errors: string[] = [];
    // All pages form one document; the amount in words and the signature text are never read.
    const lines = text.split(/\n|\f/).map((l) => l.trim());
    const subtotalAt = lines.findIndex((l) => /^Subtotal\s*:/i.test(l));
    const body = subtotalAt >= 0 ? lines.slice(0, subtotalAt) : lines;

    const lineItems: LineItem[] = [];
    body.forEach((line, i) => {
      const m = ROW.exec(line);
      if (!m) return;
      const rest: string[] = [];
      for (let j = i + 1; j < body.length && !ROW.test(body[j]!); j++) rest.push(body[j]!);
      const periodTo = rest.find((l) => new RegExp(`^${DMY}$`).test(l));
      lineItems.push({
        description: [m[2]!.trim(), ...descriptionTail(rest)].join(" "),
        periodFrom: dayFirstDate(m[4]!),
        periodTo: periodTo ? dayFirstDate(periodTo) : null,
        qty: m[5] ? Number(m[5].replace(/,/g, "")) : null,
        unitPrice: m[6] ? toPaise(m[6]) : null,
        currentCharge: toPaise(m[7]!),
      });
    });

    const amount = (label: RegExp) => {
      const m = new RegExp(String.raw`^${label.source}\s+${A}$`, "m").exec(text);
      return m ? toPaise(m[1]!) : null;
    };
    const taxable = amount(/Subtotal:/);
    const cgst = amount(/CGST\s*[\d.]*%?/);
    const sgst = amount(/(?:SGST|UTGST)\s*[\d.]*%?/);
    const igst = amount(/IGST\s*[\d.]*%?/);
    const anyTax = cgst !== null || sgst !== null || igst !== null;

    if (!lineItems.length) errors.push("No line items could be read");
    else if (taxable !== null) {
      const sum = lineItems.reduce((s, li) => s + (li.currentCharge ?? 0), 0);
      if (sum !== taxable)
        errors.push(
          `Line items add up to ${(sum / 100).toFixed(2)}, but the subtotal is ${(taxable / 100).toFixed(2)}`,
        );
    }

    // "GSTN : <bill-to>  GSTN : <from>": Ctrl S's own GSTIN carries its PAN.
    const gstins = [...text.matchAll(/GSTN\s*:\s*(\w{15})/g)]
      .map((m) => m[1]!)
      .filter((g) => GSTIN.test(g));
    const pos = match(text, /Place Of Supply\s*:\s*([A-Za-z ]+?)\s*$/m);
    return {
      vendor: ctrls.vendor.name,
      docType: "invoice",
      invoiceNo: match(text, /Invoice No\s*:\s*(\d+)/),
      invoiceDate: dayFirstDate(match(text, new RegExp(`Invoice Date\\s*:\\s*(${DMY})`)) ?? ""),
      dueDate: dayFirstDate(match(text, new RegExp(`Due Date\\s*:\\s*(${DMY})`)) ?? ""),
      taxable,
      cgst: anyTax ? (cgst ?? 0) : null,
      sgst: anyTax ? (sgst ?? 0) : null,
      igst: anyTax ? (igst ?? 0) : null,
      totalTax: anyTax ? (cgst ?? 0) + (sgst ?? 0) + (igst ?? 0) : null,
      total: amount(/Total/),
      customerGstin: gstins.find((g) => !g.includes(CTRLS_PAN)) ?? null,
      vendorGstin: gstins.find((g) => g.includes(CTRLS_PAN)) ?? null,
      placeOfSupply: pos ? titleCase(pos) : null,
      bankRef: null,
      lineItems,
      warnings,
      errors,
    };
  },
};

/** "7279.695" or "36,291.75" -> paise, rounding half up: the portal prints taxes to 3 decimals. */
export function paiseRounded(s: string): number | null {
  const m = /^(-)?(\d+)(?:\.(\d{1,3}))?$/.exec(s.trim().replace(/,/g, ""));
  if (!m) return null;
  const thousandths = Number(m[2]) * 1000 + Number((m[3] ?? "").padEnd(3, "0"));
  const paise = Math.floor((thousandths + 5) / 10);
  return m[1] ? -paise : paise;
}

const PORTAL_DATE = String.raw`\d{1,2}-[A-Za-z]{3}-\d{4}`;
const NUM = String.raw`(-?[\d,]+(?:\.\d{1,3})?)`;

/**
 * The customer-portal ("digi") download: "Invoice: C00129734", "Sub Total :", "CGST(9%) :  7279.695".
 * Item rows end in the billing frequency and the price: "2  PO No : …  MAHARASHTRA  Quaterly  16,500.00".
 */
function parseDigi(text: string) {
  const warnings: string[] = [];
  const errors: string[] = [];
  const lines = text.split(/\n|\f/).map((l) => l.trim());
  const at = (label: string) => {
    const m = new RegExp(String.raw`^${label}\s*:\s*${NUM}\s*$`, "m").exec(text);
    return m ? paiseRounded(m[1]!) : null;
  };
  const rowRe = new RegExp(
    String.raw`^(\d{1,3})\s+(.*?)\s*(Monthly|Quaterly|Quarterly|Half[- ]?Yearly|Yearly|Annually|One[- ]?Time)\s+${NUM}$`,
    "i",
  );
  const lineItems: LineItem[] = [];
  lines.forEach((line, i) => {
    const m = rowRe.exec(line);
    if (!m) return;
    const near = lines.slice(Math.max(0, i - 2), i + 3).join(" ");
    const dates = [...near.matchAll(new RegExp(PORTAL_DATE, "g"))].map((d) => dayFirstDate(d[0]));
    lineItems.push({
      description: m[2]!.replace(/^PO No\s*:\s*\S+\s*/i, "").trim() || null,
      periodFrom: dates[0] ?? null,
      periodTo: dates[1] ?? null,
      currentCharge: paiseRounded(m[4]!),
    });
  });
  const taxable = at("Sub Total");
  const cgst = at(String.raw`CGST\s*\([\d.]+%\)`);
  const sgst = at(String.raw`(?:SGST|UTGST)\s*\([\d.]+%\)`);
  const igst = at(String.raw`IGST\s*\([\d.]+%\)`);
  const anyTax = cgst !== null || sgst !== null || igst !== null;
  if (!lineItems.length) errors.push("No line items could be read");
  else if (taxable !== null) {
    const sum = lineItems.reduce((s, li) => s + (li.currentCharge ?? 0), 0);
    if (sum !== taxable)
      errors.push(
        `Line items add up to ${(sum / 100).toFixed(2)}, but the subtotal is ${(taxable / 100).toFixed(2)}`,
      );
  }
  const gstins = [...text.matchAll(/GSTN\s*:\s*(\w{15})/g)]
    .map((m) => m[1]!)
    .filter((g) => GSTIN.test(g));
  const customerGstin = gstins.find((g) => !g.includes(CTRLS_PAN)) ?? null;
  let vendorGstin = gstins.find((g) => g.includes(CTRLS_PAN)) ?? null;
  if (!vendorGstin) {
    vendorGstin = gstins.find((g) => g !== customerGstin) ?? null;
    if (vendorGstin)
      warnings.push(`Vendor GSTIN ${vendorGstin} is not Ctrl S's usual one (PAN ${CTRLS_PAN})`);
  }
  const date = (label: string) =>
    dayFirstDate(match(text, new RegExp(String.raw`${label}\s*:\s*(${PORTAL_DATE})`)) ?? "");
  return {
    vendor: ctrls.vendor.name,
    docType: "invoice" as const,
    invoiceNo: match(text, /^Invoice:\s*(C+\d+)/m),
    invoiceDate: date("Invoice Date"),
    dueDate: date("Due Date"),
    taxable,
    cgst: anyTax ? (cgst ?? 0) : null,
    sgst: anyTax ? (sgst ?? 0) : null,
    igst: anyTax ? (igst ?? 0) : null,
    totalTax: anyTax ? (cgst ?? 0) + (sgst ?? 0) + (igst ?? 0) : null,
    total: at(String.raw`Total \(INR\)`),
    customerGstin,
    vendorGstin,
    placeOfSupply: null,
    bankRef: null,
    lineItems,
    warnings,
    errors,
  };
}
