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
export type Status = (typeof STATUSES)[number] | "extra_on_file";

export const STATUS_LABELS: Record<Status, string> = {
  unknown_vendor: "Unknown vendor",
  vendor_not_supported: "Vendor not supported yet",
  missing_pdf: "Missing PDF",
  amount_mismatch: "Amount mismatch",
  tax_type_mismatch: "Tax type mismatch",
  date_mismatch: "Date mismatch",
  duplicate: "Duplicate",
  arithmetic_error: "Arithmetic error",
  tds_mismatch: "TDS mismatch",
  missing_invoice_no: "Missing invoice no",
  found: "Found",
  extra_on_file: "Extra on file",
};

/** Colour class: fine, error, sheet problem, or neutral ("cannot check yet" is not an error). */
export const tone = (s: Status) =>
  s === "found"
    ? "tone-ok"
    : s === "vendor_not_supported" || s === "extra_on_file"
      ? "tone-neutral"
      : ["date_mismatch", "duplicate", "arithmetic_error", "tds_mismatch"].includes(s)
        ? "tone-warn"
        : "tone-bad";

export interface Issue {
  code: string;
  message: string;
  field?: string;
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
}
export interface AuditRow {
  _id: string;
  rowNo: number | null;
  status: Status;
  issues: Issue[];
  vendorName: string | null;
  invoiceNo: string | null;
  sheet: SheetValues | null;
  pdf: PdfValues | null;
}
export interface AuditRun {
  _id: string;
  createdAt: string;
  status: "running" | "done" | "failed";
  error?: string;
  durationMs?: number;
  file: { originalName: string };
  sheetName: string;
  mapping: { name: string | null; fixedVendorName: string | null };
  progress: { done: number; total: number };
  counts: Partial<Record<Status, number>>;
  skipped?: { rowNo: number; reason: string }[];
  dateRange: { from: string; to: string } | null;
  vendorsNotInSheet?: { vendorId: string; name: string; bills: number; total: number }[];
}
