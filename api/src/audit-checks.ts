/**
 * The audit rules, one function per check, with no I/O so each can be tested alone.
 * Money is integer paise; dates are "YYYY-MM-DD".
 */

/** Row statuses, most serious first. A row's status is its most serious issue. */
export const STATUSES = [
  "unknown_vendor",
  "vendor_not_supported",
  "missing_pdf",
  "amount_mismatch",
  "tax_type_mismatch",
  "date_mismatch",
  "duplicate",
  "arithmetic_error",
  "tds_mismatch",
  "missing_invoice_no",
  "found",
] as const;
export type Status = (typeof STATUSES)[number];
/** `doc_needs_review` is a warning: it never decides the status. `extra_on_file` marks bills no row lists. */
export type IssueCode = Exclude<Status, "found"> | "doc_needs_review" | "extra_on_file";

export interface Issue {
  code: IssueCode;
  message: string;
  field?: string;
  sheet?: number | string | null;
  pdf?: number | string | null;
  diff?: number; // pdf - sheet, in paise or days
}

export interface SheetValues {
  invoiceDate: string | null;
  vendor: string | null;
  invoiceNo: string | null;
  taxable: number | null;
  cgst: number | null;
  sgst: number | null;
  igst: number | null;
  total: number | null;
  tds: number | null;
  totalPaid: number | null;
  bankRef: string | null;
  bankDate: string | null;
  bankAmount: number | null;
}

export interface PdfValues {
  documentId: string;
  originalName: string;
  invoiceNo: string;
  invoiceDate: string | null;
  docType: string | null;
  taxable: number | null;
  cgst: number | null;
  sgst: number | null;
  igst: number | null;
  total: number | null;
  parseStatus: string;
  parseErrors: string[];
}

export interface Tolerances {
  amountPaise: number;
  tdsPaise: number;
  dateDays: number;
}

/** Which sheet fields have a column; a field without one is never checked. Absent means all are mapped. */
export type Mapped = Partial<Record<keyof SheetValues, boolean>>;

export interface RowContext {
  // null: unknown vendor. matchSource "statement": rows are checked against statement lines, not bills.
  vendor: {
    name: string;
    hasParser: boolean;
    tdsRate: number;
    matchSource?: "document" | "statement";
  } | null;
  doc: PdfValues | null;
  duplicateRows: number[]; // other rows with the same vendor and invoice number
  readErrors: Issue[]; // cells that could not be read (not an amount, not a date)
  tolerances: Tolerances;
  mapped?: Mapped;
}

const money = new Intl.NumberFormat("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
export const rupees = (p: number) => money.format(p / 100);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const showDate = (iso: string) =>
  `${iso.slice(8, 10)} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

const AMOUNT_FIELDS = [
  ["taxable", "Taxable"],
  ["cgst", "CGST"],
  ["sgst", "SGST"],
  ["igst", "IGST"],
  ["total", "Total"],
] as const;

const taxType = (v: { cgst: number | null; sgst: number | null; igst: number | null }) =>
  v.igst ? "IGST" : v.cgst || v.sgst ? "CGST+SGST" : null;

/**
 * Taxable, taxes and total against the PDF; tax type; date; and a warning if the PDF needs review.
 * Fields the sheet has no column for are skipped, and so are taxes when the PDF has no tax breakdown
 * (a statement line carries only the total).
 */
export function comparePdf(
  s: SheetValues,
  d: PdfValues,
  tol: Tolerances,
  mapped: Mapped = {},
): Issue[] {
  const issues: Issue[] = [];
  const has = (f: keyof SheetValues) => mapped[f] !== false;
  const pdfHasTaxes = d.cgst !== null || d.sgst !== null || d.igst !== null;
  const sheetType = taxType(s);
  const pdfType = taxType(d);
  const typesDiffer = sheetType !== null && pdfType !== null && sheetType !== pdfType;
  if (typesDiffer) {
    issues.push({
      code: "tax_type_mismatch",
      message: `Tax type differs: sheet has ${sheetType}, PDF has ${pdfType}`,
      sheet: sheetType,
      pdf: pdfType,
    });
  }
  for (const [field, label] of AMOUNT_FIELDS) {
    const isTax = field !== "taxable" && field !== "total";
    // Not comparable, or already reported as a tax-type mismatch.
    if (!has(field) || (isTax && (typesDiffer || !pdfHasTaxes))) continue;
    // A tax missing on one side is zero there; a missing taxable or total cannot be compared.
    const sv = isTax ? (s[field] ?? 0) : s[field];
    const pv = isTax ? (d[field] ?? 0) : d[field];
    if (sv === null || pv === null) continue;
    const diff = pv - sv;
    if (Math.abs(diff) > tol.amountPaise) {
      issues.push({
        code: "amount_mismatch",
        field,
        sheet: sv,
        pdf: pv,
        diff,
        message: `${label} differs: sheet ${rupees(sv)}, PDF ${rupees(pv)}, difference ${rupees(diff)}`,
      });
    }
  }
  if (s.invoiceDate && d.invoiceDate) {
    const diff = daysBetween(s.invoiceDate, d.invoiceDate);
    if (Math.abs(diff) > tol.dateDays) {
      issues.push({
        code: "date_mismatch",
        sheet: s.invoiceDate,
        pdf: d.invoiceDate,
        diff,
        message: `Invoice date differs: sheet ${showDate(s.invoiceDate)}, PDF ${showDate(d.invoiceDate)} (${Math.abs(diff)} day${Math.abs(diff) === 1 ? "" : "s"})`,
      });
    }
  }
  if (d.parseStatus === "needs_review") {
    const why = d.parseErrors.length ? `: ${d.parseErrors.join("; ")}` : "";
    issues.push({
      code: "doc_needs_review",
      message: `The matched PDF is marked "needs review"${why}`,
    });
  }
  return issues;
}

/** The sheet's own sums: taxable + taxes = total, and total - TDS = total paid. Blank required amounts too. */
export function checkArithmetic(s: SheetValues, tol: Tolerances, mapped: Mapped = {}): Issue[] {
  const issues: Issue[] = [];
  if (s.invoiceNo) {
    if (s.taxable === null && mapped.taxable !== false)
      issues.push({
        code: "arithmetic_error",
        field: "taxable",
        message: "Taxable amount is blank",
      });
    if (s.total === null)
      issues.push({ code: "arithmetic_error", field: "total", message: "Total is blank" });
  }
  if (s.taxable !== null && s.total !== null) {
    const sum = s.taxable + (s.cgst ?? 0) + (s.sgst ?? 0) + (s.igst ?? 0);
    if (Math.abs(sum - s.total) > tol.amountPaise) {
      issues.push({
        code: "arithmetic_error",
        field: "total",
        sheet: s.total,
        diff: s.total - sum,
        message: `Taxable + taxes = ${rupees(sum)}, but Total is ${rupees(s.total)} (difference ${rupees(s.total - sum)})`,
      });
    }
  }
  if (s.total !== null && s.tds !== null && s.totalPaid !== null) {
    const expected = s.total - s.tds;
    if (Math.abs(expected - s.totalPaid) > tol.amountPaise) {
      issues.push({
        code: "arithmetic_error",
        field: "totalPaid",
        sheet: s.totalPaid,
        diff: s.totalPaid - expected,
        message: `Total − TDS = ${rupees(expected)}, but Total paid is ${rupees(s.totalPaid)} (difference ${rupees(s.totalPaid - expected)})`,
      });
    }
  }
  return issues;
}

/** TDS against taxable × the vendor's rate. Only checked when the sheet has a TDS figure. */
export function checkTds(s: SheetValues, tdsRate: number, tol: Tolerances): Issue[] {
  if (s.tds === null || s.taxable === null) return [];
  const expected = Math.round(s.taxable * tdsRate);
  const diff = s.tds - expected;
  if (Math.abs(diff) <= tol.tdsPaise) return [];
  return [
    {
      code: "tds_mismatch",
      sheet: s.tds,
      diff,
      message: `TDS differs: sheet ${rupees(s.tds)}, expected ${+(tdsRate * 100).toFixed(4)}% of taxable = ${rupees(expected)} (difference ${rupees(diff)})`,
    },
  ];
}

export function checkRow(s: SheetValues, ctx: RowContext): Issue[] {
  const issues: Issue[] = [...ctx.readErrors];
  const hasAmounts = [s.taxable, s.cgst, s.sgst, s.igst, s.total, s.tds, s.totalPaid].some(
    (v) => v !== null,
  );
  if (!s.invoiceNo && hasAmounts) {
    issues.push({
      code: "missing_invoice_no",
      message: "Amounts are filled in but the invoice number is blank",
    });
  }
  if (!ctx.vendor) {
    issues.push({
      code: "unknown_vendor",
      message: s.vendor
        ? `Vendor "${s.vendor.trim()}" is not in the vendor list`
        : "Vendor is blank",
    });
  } else if (!ctx.vendor.hasParser) {
    issues.push({
      code: "vendor_not_supported",
      message: `${ctx.vendor.name} bills cannot be read yet, so this row was not checked against a PDF`,
    });
  } else if (s.invoiceNo) {
    const no = s.invoiceNo.trim();
    if (ctx.doc) issues.push(...comparePdf(s, ctx.doc, ctx.tolerances, ctx.mapped));
    else if (ctx.vendor.matchSource === "statement") {
      issues.push({
        code: "missing_pdf",
        message: `Invoice ${no} is not on any ${ctx.vendor.name} statement on file`,
      });
    } else
      issues.push({ code: "missing_pdf", message: `No ${ctx.vendor.name} bill ${no} on file` });
  }
  if (ctx.duplicateRows.length) {
    const rows = ctx.duplicateRows.join(", ");
    issues.push({
      code: "duplicate",
      message: `Invoice ${s.invoiceNo?.trim()} also appears on row${ctx.duplicateRows.length > 1 ? "s" : ""} ${rows}`,
    });
  }
  issues.push(...checkArithmetic(s, ctx.tolerances, ctx.mapped));
  if (ctx.vendor) issues.push(...checkTds(s, ctx.vendor.tdsRate, ctx.tolerances));
  return issues;
}

/** The most serious issue decides; warnings alone leave the row "found". */
export function statusOf(issues: Issue[]): Status {
  let best = STATUSES.length - 1;
  for (const i of issues) {
    const rank = STATUSES.indexOf(i.code as Status);
    if (rank >= 0 && rank < best) best = rank;
  }
  return STATUSES[best]!;
}
