import type { TextItem } from "../pdf-text.js";

export type DocType = "invoice" | "credit_note" | "statement";

/**
 * Money is integer paise everywhere; dates are ISO "YYYY-MM-DD"; null means "not on the document".
 * Each vendor fills the fields its bills have.
 */
export interface LineItem {
  lsi?: string | null;
  description?: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  bandwidth?: string | null;
  qty?: number | null;
  unitPrice?: number | null;
  annualCharge?: number | null;
  currentCharge: number | null; // the line's amount
  cgst?: number | null;
  sgst?: number | null;
  igst?: number | null;
  totalTax?: number | null;
}

export type StatementLineType =
  "opening" | "invoice" | "payment" | "tax_withheld" | "credit_note" | "other";

/** One row of a statement of accounts. `amount` is the Amount column (credit notes negative), `payment` the Payments column. */
export interface StatementLine {
  lineNo: number; // 1-based, in statement order
  page: number;
  date: string | null;
  type: StatementLineType;
  typeText: string; // as printed, e.g. "Payment Received"
  number: string | null; // the row's own number: invoice ID, credit note number, payment number
  reference: string | null; // the invoice ID for an invoice; the invoice (or payment) it applies to otherwise
  details: string;
  amount: number | null;
  payment: number | null;
  balance: number | null;
}

export interface Statement {
  periodFrom: string | null;
  periodTo: string | null;
  openingBalance: number | null;
  invoicedAmount: number | null;
  amountPaid: number | null;
  balanceDue: number | null;
  lines: StatementLine[];
}

export interface ParsedDocument {
  vendor: string;
  docType: DocType;
  invoiceNo: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  taxable: number | null;
  cgst: number | null;
  sgst: number | null;
  igst: number | null;
  totalTax: number | null;
  total: number | null;
  customerGstin: string | null;
  vendorGstin: string | null;
  placeOfSupply: string | null;
  bankRef: string | null;
  lineItems: LineItem[];
  warnings: string[]; // noted, but the document can still be ok
  errors?: string[]; // the parser's own checks that failed: the document needs review
  statement?: Statement; // docType "statement" only
}

/** One file per vendor. `text` is the PDF text layer, pages separated by "\f"; `layout` adds positions. */
export interface Parser {
  vendor: { name: string; aliases: string[]; matchSource?: "document" | "statement" };
  detect(text: string): boolean;
  parse(text: string, layout?: { items: TextItem[][] }): ParsedDocument;
}
