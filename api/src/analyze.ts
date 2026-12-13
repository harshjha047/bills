import { findParser } from "./parsers/index.js";
import type { ParsedDocument, Statement } from "./parsers/types.js";
import { extractLayout, type Layout } from "./pdf-text.js";

export type ParseOutcome = "ok" | "needs_review" | "failed";

/** Why a document needs a person: the review queue's filter. */
export type ReviewReason =
  "unknown_vendor" | "validation_failed" | "no_text" | "unreadable" | "other";

export interface Analysis {
  parseStatus: ParseOutcome;
  parseErrors: string[];
  rawText: string;
  parsed: ParsedDocument | null;
  reviewReason: ReviewReason | null;
}

const TOLERANCE_PAISE = 5;
const rupees = (p: number) => (p / 100).toFixed(2);

/** Mandatory page-1 values and the totals check. Returns plain-language reasons; empty means valid. */
export function validate(d: ParsedDocument): string[] {
  const errors: string[] = [];
  const required = {
    invoiceNo: "bill number",
    invoiceDate: "bill date",
    taxable: "taxable amount (sub-total)",
    totalTax: "total taxes",
    total: "total amount",
  } as const;
  for (const [key, label] of Object.entries(required)) {
    if (d[key as keyof typeof required] === null) errors.push(`Missing ${label} on page 1`);
  }
  if (d.cgst === null && d.sgst === null && d.igst === null)
    errors.push("No CGST, SGST or IGST amount on page 1");
  if (d.taxable !== null && d.total !== null) {
    const sum = d.taxable + (d.cgst ?? 0) + (d.sgst ?? 0) + (d.igst ?? 0);
    if (Math.abs(sum - d.total) > TOLERANCE_PAISE) {
      errors.push(
        `Amounts do not add up: taxable + taxes = ${rupees(sum)}, but the bill total is ${rupees(d.total)}`,
      );
    }
  }
  return errors;
}

const showRupees = (p: number) => (p / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 });

/**
 * A statement must add up: every row's printed balance is the previous balance plus its amount minus its
 * payment (credit notes are negative amounts, refunds negative payments), and opening + invoiced - paid
 * is the balance due. Every failure names its row.
 */
export function validateStatement(st: Statement): string[] {
  const errors: string[] = [];
  const required = {
    periodFrom: "period start",
    periodTo: "period end",
    openingBalance: "opening balance",
    invoicedAmount: "invoiced amount",
    amountPaid: "amount paid",
    balanceDue: "balance due",
  } as const;
  for (const [key, label] of Object.entries(required)) {
    if (st[key as keyof typeof required] === null)
      errors.push(`Missing ${label} in the account summary`);
  }
  if (!st.lines.length) errors.push("No statement rows");
  let prev = 0;
  for (const l of st.lines) {
    const where = `Row ${l.lineNo} (${l.date ?? "no date"}, ${l.typeText || l.type}, page ${l.page})`;
    if (l.balance === null) {
      errors.push(`${where}: no balance printed`);
      continue;
    }
    const expected = prev + (l.amount ?? 0) - (l.payment ?? 0);
    if (expected !== l.balance) {
      errors.push(
        `${where}: running balance should be ${showRupees(expected)}, the statement shows ${showRupees(l.balance)}`,
      );
    }
    prev = l.balance;
  }
  const { openingBalance: o, invoicedAmount: inv, amountPaid: paid, balanceDue: due } = st;
  if (o !== null && inv !== null && paid !== null && due !== null && o + inv - paid !== due) {
    errors.push(
      `Summary does not add up: opening + invoiced - paid = ${showRupees(o + inv - paid)}, balance due is ${showRupees(due)}`,
    );
  }
  const last = st.lines.at(-1)?.balance;
  if (due !== null && last != null && last !== due) {
    errors.push(
      `The last row's balance ${showRupees(last)} differs from the balance due ${showRupees(due)}`,
    );
  }
  return errors;
}

/** Bill number in names like "21-100210353-BBL212608B008417-BW-14-Aug-2025.pdf". */
export const billNoFromFilename = (name: string) =>
  /^\d+-\d+-([A-Z0-9]+)-BW(?:CN)?-/i.exec(name)?.[1] ?? null;

export async function analyzePdf(data: Uint8Array, originalName: string): Promise<Analysis> {
  let layout: Layout;
  try {
    layout = await extractLayout(data);
  } catch {
    return {
      parseStatus: "failed",
      parseErrors: ["The PDF could not be read (damaged or password-protected)"],
      rawText: "",
      parsed: null,
      reviewReason: "unreadable",
    };
  }
  if (!layout.pages.length) {
    return {
      parseStatus: "failed",
      parseErrors: ["The PDF has no text layer (probably a scan), so it cannot be read"],
      rawText: "",
      parsed: null,
      reviewReason: "no_text",
    };
  }
  const rawText = layout.pages.join("\f");
  const parser = findParser(rawText);
  if (!parser) {
    return {
      parseStatus: "needs_review",
      parseErrors: ["unknown vendor"],
      rawText,
      parsed: null,
      reviewReason: "unknown_vendor",
    };
  }

  const parsed = parser.parse(rawText, layout);
  const fromName = billNoFromFilename(originalName);
  if (fromName && parsed.invoiceNo && fromName.toUpperCase() !== parsed.invoiceNo) {
    parsed.warnings.push(`File name says bill ${fromName}, but the bill says ${parsed.invoiceNo}`);
  }
  const checks =
    parsed.docType === "statement" && parsed.statement
      ? validateStatement(parsed.statement)
      : validate(parsed);
  const parseErrors = [...(parsed.errors ?? []), ...checks];
  return {
    parseStatus: parseErrors.length ? "needs_review" : "ok",
    parseErrors,
    rawText,
    parsed,
    reviewReason: parseErrors.length ? "validation_failed" : null,
  };
}
