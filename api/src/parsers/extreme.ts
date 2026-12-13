import type { TextItem } from "../pdf-text.js";
import type { Parser, StatementLine, StatementLineType } from "./types.js";
import { AMOUNT, dayFirstDate, match, toPaise } from "./util.js";

const A = `(${AMOUNT})`;
const MONEY = /^\(?-?[\d,]+\.\d{2}\)?$/;
const ROW_DATE = /^\d{2}\.\d{2}\.\d{4}$/;
const INVOICE_ID = /\b(C[MNCK]?\d{4,})\b/; // C015745, CM07934, CN00601, CC03313, CK00143

/** "(37,052.00)" -> -3705200 */
const money = (s: string) => {
  const v = toPaise(s.replace(/[()]/g, ""));
  return v === null ? null : s.startsWith("(") ? -v : v;
};

const TYPES: [RegExp, StatementLineType][] = [
  [/opening balance/i, "opening"],
  [/^invoice$/i, "invoice"],
  [/^payment received$/i, "payment"],
  [/^tax withheld$/i, "tax_withheld"],
  [/^credit note$/i, "credit_note"],
];

interface Line {
  y: number;
  text: string;
}

/** Items of one column grouped into text lines, top to bottom. */
function columnLines(items: TextItem[]): Line[] {
  const lines: { y: number; parts: TextItem[] }[] = [];
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < 2);
    if (line) line.parts.push(it);
    else lines.push({ y: it.y, parts: [it] });
  }
  return lines.map((l) => ({
    y: l.y,
    text: l.parts
      .sort((a, b) => a.x - b.x)
      .map((p) => p.str.trim())
      .join(" "),
  }));
}

/**
 * A wrapped cell is centred on its row's date line, so it has as many lines above that line as below.
 * Walking the rows top to bottom, each row takes its unclaimed lines above, the line level with it,
 * and the same number of lines below. Returns the cells and the lines no row claimed.
 */
function assignCells(lines: Line[], anchors: number[]) {
  const cells = anchors.map(() => [] as string[]);
  const used = new Set<Line>();
  anchors.forEach((y, i) => {
    const next = anchors[i + 1] ?? -Infinity;
    const above = lines.filter((l) => !used.has(l) && l.y > y + 2);
    const level = lines.filter((l) => !used.has(l) && Math.abs(l.y - y) <= 2);
    const below = lines
      .filter((l) => !used.has(l) && l.y < y - 2 && l.y > next + 2)
      .slice(0, above.length);
    for (const l of [...above, ...level, ...below]) {
      used.add(l);
      cells[i]!.push(l.text);
    }
  });
  return { cells, leftover: lines.filter((l) => !used.has(l)) };
}

/** Extreme Infocom Pvt. Ltd. ("EXTREME IX"): the yearly Statement of Accounts. */
export const extreme: Parser = {
  vendor: {
    name: "Extreme Infocom Pvt. Ltd.",
    aliases: ["Extreme IX", "EXTREME IX", "Extreme Infocom Pvt Ltd", "EXTREME INFOCOM PVT. LTD."],
    matchSource: "statement",
  },

  detect: (text) => /Extreme Infocom/i.test(text) && /Statement of Accounts/i.test(text),

  parse(text, layout) {
    const warnings: string[] = [];
    const errors: string[] = [];
    const summary = (label: string) => {
      const m = new RegExp(String.raw`${label}\s+${A}`).exec(text);
      return m ? toPaise(m[1]!) : null;
    };
    const period = /(\d{2}\.\d{2}\.\d{4})\s+To\s+(\d{2}\.\d{2}\.\d{4})/.exec(text);

    const lines: StatementLine[] = [];
    if (!layout) errors.push("Text positions are needed to read the statement table");
    layout?.items.forEach((items, p) => {
      const head = items.find((i) => i.str.trim() === "Transactions");
      const col = (name: string) =>
        items.find((i) => i.str.trim() === name && head && Math.abs(i.y - head.y) < 2);
      const [details, amount, payments, balance] = ["Details", "Amount", "Payments", "Balance"].map(
        col,
      );
      if (!head || !details || !amount || !payments || !balance) return; // a page without the table
      const right = {
        amount: amount.x + amount.w,
        payment: payments.x + payments.w,
        balance: balance.x + balance.w,
      };

      const body = items.filter((i) => i.y < head.y - 2);
      const anchorItems = body
        .filter((i) => i.x < head.x - 5 && ROW_DATE.test(i.str.trim()))
        .sort((a, b) => b.y - a.y);
      if (!anchorItems.length) return;
      const anchors = anchorItems.map((a) => a.y);

      const nums = {
        amount: [] as TextItem[],
        payment: [] as TextItem[],
        balance: [] as TextItem[],
      };
      const trans: TextItem[] = [];
      const detail: TextItem[] = [];
      for (const it of body) {
        if (anchorItems.includes(it)) continue;
        const s = it.str.trim();
        const end = it.x + it.w;
        const numCol = MONEY.test(s)
          ? (Object.entries(right).find(([, r]) => Math.abs(end - r) < 10)?.[0] as
              keyof typeof nums | undefined)
          : undefined;
        if (numCol) nums[numCol].push(it);
        else if (it.x >= details.x - 3) detail.push(it);
        else if (it.x >= head.x - 3) trans.push(it);
      }
      const t = assignCells(columnLines(trans), anchors);
      const d = assignCells(columnLines(detail), anchors);
      const lastY = anchors.at(-1)!;
      for (const l of [...t.leftover, ...d.leftover].filter((l) => l.y > lastY)) {
        warnings.push(`Page ${p + 1}: text "${l.text}" could not be placed in a row`);
      }

      anchorItems.forEach((a, i) => {
        const cell = (k: keyof typeof nums) => {
          const hit = nums[k].find((n) => Math.abs(n.y - a.y) <= 3);
          return hit ? money(hit.str.trim()) : null;
        };
        const typeText = t.cells[i]!.join(" ").trim();
        const detailsText = d.cells[i]!.join(" ").replace(/\s+/g, " ").trim();
        const type = TYPES.find(([re]) => re.test(typeText))?.[1] ?? "other";
        const date = dayFirstDate(a.str.trim());
        if (type === "other")
          warnings.push(`Row on ${a.str.trim()}: unexpected type "${typeText}", stored as "other"`);
        const paidFor = match(detailsText, new RegExp(`for payment of\\s+${INVOICE_ID.source}`));
        const paymentNo = match(detailsText, /^Ref\S*\s+(?:.*?\s)?([A-Z]?\d{4,6})\b/);
        let number: string | null = null;
        let reference: string | null = null;
        if (type === "invoice") number = reference = match(detailsText, INVOICE_ID);
        else if (type === "credit_note") {
          number = match(detailsText, /\b(CN[A-Z]*-\d+)\b/);
          reference = paidFor;
        } else if (type === "payment" || type === "other") {
          number = paymentNo;
          reference = paidFor ?? paymentNo;
        } else if (type === "tax_withheld")
          reference = match(detailsText, /Payment Number\s*-\s*(\S+)/);
        lines.push({
          lineNo: lines.length + 1,
          page: p + 1,
          date,
          type,
          typeText,
          number,
          reference,
          details: detailsText,
          amount: cell("amount"),
          payment: cell("payment"),
          balance: cell("balance"),
        });
      });
    });
    if (layout && !lines.length) errors.push("No statement rows could be read");

    return {
      vendor: extreme.vendor.name,
      docType: "statement",
      invoiceNo: null,
      invoiceDate: null,
      dueDate: null,
      taxable: null,
      cgst: null,
      sgst: null,
      igst: null,
      totalTax: null,
      total: null,
      customerGstin: match(text, /To[\s\S]*?GSTIN\s+(\w{15})/),
      vendorGstin: match(text, /GSTIN\s+(\w{15})/),
      placeOfSupply: null,
      bankRef: null,
      lineItems: [],
      warnings,
      errors,
      statement: {
        periodFrom: period ? dayFirstDate(period[1]!) : null,
        periodTo: period ? dayFirstDate(period[2]!) : null,
        openingBalance: summary("Opening Balance"),
        invoicedAmount: summary("Invoiced Amount"),
        amountPaid: summary("Amount Paid"),
        balanceDue: summary("Balance Due"),
        lines,
      },
    };
  },
};
