import type { LineItem, Parser } from "./types.js";
import { AMOUNT, GSTIN, escapeRegex, match, titleCase, toIsoDate, toPaise } from "./util.js";

const A = `(${AMOUNT})`;
const RATE = String.raw`\d+(?:\.\d+)?%`;
const DATE = String.raw`\d{2}-[A-Za-z]{3}-\d{4}`;
const BANDWIDTH = /(\d+(?:\.\d+)?\s*[KMG]bps)/i;

/** Page-1 amount printed after `label`, e.g. "Sub-Total  2,151.00". */
function amount(page: string, label: string) {
  const m = new RegExp(String.raw`(?:^|\s)${escapeRegex(label)}\s+${A}(?:\s|$)`, "m").exec(page);
  return m ? toPaise(m[1]!) : null;
}

// Invoice row: LSI ... annual current  9% cgst  9% sgst  0% igst
const INVOICE_ROW = new RegExp(
  String.raw`^(\S+)\s+(.*?)\s+${A}\s+${A}\s+${RATE}\s+${A}\s+${RATE}\s+${A}\s+${RATE}\s+${A}$`,
);
// Credit-note row: LSI ... annual basic tax  <original invoice> / <reason>
const CREDIT_ROW = new RegExp(String.raw`^(\d\S*)\s+(.*?)\s+${A}\s+${A}\s+${A}\s+\S+\s*/`);

function lineItems(page3: string, creditNote: boolean): LineItem[] {
  const lines = page3.split("\n");
  const items: LineItem[] = [];
  lines.forEach((line, i) => {
    const m = (creditNote ? CREDIT_ROW : INVOICE_ROW).exec(line);
    if (!m) return;
    // Continuation lines of this row, up to its "Total" line.
    const rest: string[] = [];
    for (let j = i + 1; j < lines.length && !lines[j]!.startsWith("Total"); j++)
      rest.push(lines[j]!);
    const money = m.slice(3).map((s) => toPaise(s));
    if (creditNote) {
      const dates = m[2]!.match(new RegExp(DATE, "g")) ?? [];
      const to = rest.map((l) => match(l, new RegExp(`^(${DATE})\\s*/`))).find(Boolean) ?? null;
      items.push({
        lsi: m[1]!,
        periodFrom: dates.length ? toIsoDate(dates.at(-1)!) : null,
        periodTo: to ? toIsoDate(to) : null,
        bandwidth: match(m[2]!, BANDWIDTH),
        annualCharge: money[0]!,
        currentCharge: money[1]!,
        cgst: null,
        sgst: null,
        igst: null,
        totalTax: money[2]!,
      });
    } else {
      // The period is the first and last "01-Sep-2025"-style date in the row's first column.
      const dates = rest.flatMap((l) => l.match(/\b\d{2}-[A-Z][a-z]{2}-\d{4}\b/g) ?? []);
      const [annual, current, cgst, sgst, igst] = money;
      items.push({
        lsi: m[1]!,
        periodFrom: dates.length ? toIsoDate(dates[0]!) : null,
        periodTo: dates.length > 1 ? toIsoDate(dates.at(-1)!) : null,
        bandwidth: match(m[2]!, BANDWIDTH),
        annualCharge: annual!,
        currentCharge: current!,
        cgst: cgst!,
        sgst: sgst!,
        igst: igst!,
        totalTax: cgst! + sgst! + igst!,
      });
    }
  });
  return items;
}

export const airtel: Parser = {
  vendor: {
    name: "Bharti Airtel Ltd",
    aliases: ["BHARTI AIRTEL LTD", "Bharti Airtel Ltd", "Bharti Airtel Ltd "],
  },

  detect: (text) => text.includes("Bharti Airtel") || text.includes("AAACB2894G"),

  parse(text) {
    const pages = text.split("\f");
    const p1 = pages[0] ?? "";
    const p3 = pages.slice(2).join("\n");
    const warnings: string[] = [];
    const creditNote = /\bCredit Note\b/.test(p1);

    const date = (label: string) => {
      const raw = match(p1, new RegExp(String.raw`${label}\s+(?::\s+)?(${DATE})`));
      return raw ? toIsoDate(raw) : null;
    };

    const gstinRaw = creditNote
      ? match(p1, /Ship to GST No\.?\s*:\s*(\S+)/)
      : match(p1, /Customer GSTIN\.?\s*:\s*(\S+)/);
    let customerGstin: string | null = null;
    if (gstinRaw && gstinRaw !== "-") {
      if (GSTIN.test(gstinRaw)) customerGstin = gstinRaw;
      else warnings.push(`Customer GSTIN "${gstinRaw}" is not a valid GSTIN`);
    }

    const pos = creditNote
      ? match(p1, /^POS\s*:\s*(.+)$/m)
      : match(p1, /Place of Supply\s*:\s*(.+?)\s*$/m);
    const bankBlock = match(p1, /Bank A\/c No:([\s\S]{0,200})/);

    const doc = {
      vendor: airtel.vendor.name,
      docType: creditNote ? ("credit_note" as const) : ("invoice" as const),
      invoiceNo: match(p1, /Bill no\s+([A-Z]{2,}\d[A-Z0-9]+)/),
      invoiceDate: date("Bill date"),
      dueDate: date("Pay By date"),
      taxable: amount(p1, creditNote ? "Adjustment Charges" : "Sub-Total"),
      cgst: amount(p1, "CGST"),
      sgst: amount(p1, "SGST/UTGST"),
      igst: amount(p1, "IGST"),
      totalTax: amount(p1, "Total Taxes"),
      total: amount(p1, "Total (INR)"),
      customerGstin,
      vendorGstin:
        match(p1, /GST Registration No:\s*(\w{15})/) ?? match(p1, /GST Number:\s*(\w{15})/),
      placeOfSupply: pos ? titleCase(pos) : null,
      bankRef: bankBlock ? match(bankBlock, /\b([A-Z]{4,}\d{6,})\b/) : null,
      lineItems: lineItems(p3, creditNote),
      warnings,
    };

    if (!doc.lineItems.length) warnings.push("Line items on page 3 could not be read");
    else if (doc.taxable !== null) {
      const sum = doc.lineItems.reduce((s, li) => s + (li.currentCharge ?? 0), 0);
      if (sum !== doc.taxable) {
        warnings.push(
          `Line items add up to ${sum / 100}, but the page-1 subtotal is ${doc.taxable / 100}`,
        );
      }
    }
    return doc;
  },
};
