import type { Writable } from "node:stream";
import ExcelJS from "exceljs";
import type { Db } from "mongodb";
import { STATUSES, showDate } from "./audit-checks.js";
import type { AuditRow, AuditRun, RowStatus } from "./audit.js";
import { FIELD_LABELS, type Field } from "./mapping.js";

export const STATUS_LABELS: Record<RowStatus, string> = {
  unknown_vendor: "Unknown vendor",
  vendor_not_supported: "Vendor not supported yet",
  missing_pdf: "Missing PDF",
  amount_mismatch: "Amount mismatch",
  tax_type_mismatch: "Tax type mismatch",
  date_mismatch: "Date mismatch",
  duplicate: "Duplicate",
  arithmetic_error: "Arithmetic error",
  tds_mismatch: "TDS mismatch",
  missing_invoice_no: "Missing invoice number",
  found: "Found",
  extra_on_file: "Extra on file",
};

// Green for fine, red for errors, amber for sheet problems, neutral blue-grey for "cannot check yet".
const FILL: Record<RowStatus, string> = {
  found: "FFC6EFCE",
  vendor_not_supported: "FFDDE3EA",
  unknown_vendor: "FFFFC7CE",
  missing_pdf: "FFFFC7CE",
  amount_mismatch: "FFFFC7CE",
  tax_type_mismatch: "FFFFC7CE",
  date_mismatch: "FFFFEB9C",
  duplicate: "FFFFEB9C",
  arithmetic_error: "FFFFEB9C",
  tds_mismatch: "FFFFEB9C",
  missing_invoice_no: "FFFFC7CE",
  extra_on_file: "FFE4DFEC",
};

const fill = (cell: ExcelJS.Cell, status: RowStatus) =>
  (cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: FILL[status] } });
const rupees = (p: number | null | undefined) => (p == null ? null : p / 100);
const MONEY = "#,##0.00";
const runDate = new Intl.DateTimeFormat("en-IN", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Kolkata",
});

function header(ws: ExcelJS.Worksheet, labels: string[]) {
  const row = ws.addRow(labels);
  row.font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: labels.length } };
}

/** Builds the three-sheet report and writes it to `out`. */
export async function writeReport(db: Db, run: AuditRun, out: Writable) {
  const rows = db.collection<AuditRow>("auditRows");
  const wb = new ExcelJS.Workbook();
  wb.creator = "Bill Finder";
  wb.created = run.createdAt;

  // ---- Summary
  const sum = wb.addWorksheet("Summary");
  sum.columns = [{ width: 30 }, { width: 70 }];
  sum.addRow(["Audit report"]).font = { bold: true, size: 14 };
  sum.addRow([]);
  const t = run.tolerances;
  const mapped = Object.entries(run.mapping.columns)
    .map(
      ([f, key]) =>
        `${FIELD_LABELS[f as Field]} ← ${run.headers.find((h) => h.key === key)?.label.trim() ?? key}`,
    )
    .join("; ");
  for (const [k, v] of [
    ["Input file", run.file.originalName],
    ["Sheet", run.sheetName],
    ["Run date", `${runDate.format(run.createdAt)} IST`],
    ["Mapping", run.mapping.name ?? "(not saved)"],
    ["Columns used", mapped],
    ["Vendor for the whole sheet", run.mapping.fixedVendorName ?? "(from the vendor column)"],
    ["Rows audited", run.progress.total],
    [
      "Invoice dates in the sheet",
      run.dateRange ? `${showDate(run.dateRange.from)} to ${showDate(run.dateRange.to)}` : "-",
    ],
    ["Amount tolerance", `₹${(t.amountPaise / 100).toFixed(2)}`],
    ["TDS tolerance", `₹${(t.tdsPaise / 100).toFixed(2)}`],
    ["Date tolerance", `${t.dateDays} day${t.dateDays === 1 ? "" : "s"}`],
  ] as const) {
    sum.addRow([k, v]).getCell(1).font = { bold: true };
  }
  sum.addRow([]);
  sum.addRow(["Status", "Rows"]).font = { bold: true };
  for (const s of [...STATUSES, "extra_on_file"] as RowStatus[]) {
    const r = sum.addRow([STATUS_LABELS[s], run.counts[s] ?? 0]);
    fill(r.getCell(1), s);
    r.getCell(2).alignment = { horizontal: "left" };
  }
  sum.addRow([]);
  sum.addRow([`Skipped rows (${run.skipped.length})`]).font = { bold: true };
  sum.addRow(["Row", "Reason"]).font = { bold: true };
  for (const s of run.skipped)
    sum.addRow([s.rowNo, s.reason]).getCell(1).alignment = { horizontal: "left" };

  // Vendors with bills dated in the sheet's range but no rows in it (they are not listed as extras).
  const notInSheet = run.vendorsNotInSheet ?? [];
  sum.addRow([]);
  sum.addRow([`Vendors on file but not in the sheet (${notInSheet.length})`]).font = { bold: true };
  sum.addRow(["Vendor", "Bills", "Total value"]).font = { bold: true };
  for (const v of notInSheet) {
    const r = sum.addRow([v.name, v.bills, v.total / 100]);
    r.getCell(2).alignment = { horizontal: "left" };
    r.getCell(3).numFmt = MONEY;
  }

  // ---- Audit: the original columns, then the findings.
  const audit = wb.addWorksheet("Audit");
  const first = run.headers.length + 2; // column of "Status"
  header(audit, [
    "Row",
    ...run.headers.map((h) => h.label),
    "Status",
    "Issues",
    "Matched file",
    "PDF taxable",
    "PDF CGST",
    "PDF SGST",
    "PDF IGST",
    "PDF total",
  ]);
  for await (const r of rows
    .find({ auditRunId: run._id, rowNo: { $ne: null } })
    .sort({ rowNo: 1 })) {
    const p = r.pdf;
    const row = audit.addRow([
      r.rowNo,
      ...run.headers.map((h) => r.values[h.key] ?? null),
      STATUS_LABELS[r.status],
      r.issues.map((i) => i.message).join("\n"),
      p?.originalName ?? null,
      rupees(p?.taxable),
      rupees(p?.cgst),
      rupees(p?.sgst),
      rupees(p?.igst),
      rupees(p?.total),
    ]);
    row.eachCell((cell) => {
      if (cell.value instanceof Date) cell.numFmt = "dd-mm-yyyy";
    });
    fill(row.getCell(first), r.status);
    row.getCell(first + 1).alignment = { wrapText: true, vertical: "top" };
    for (let c = first + 3; c <= first + 7; c++) row.getCell(c).numFmt = MONEY;
  }
  audit.getColumn(1).width = 7;
  audit.getColumn(first).width = 22;
  audit.getColumn(first + 1).width = 70;
  audit.getColumn(first + 2).width = 45;

  // ---- Extra on file
  const extra = wb.addWorksheet("Extra on file");
  header(extra, [
    "Vendor",
    "Invoice no",
    "Invoice date",
    "Type",
    "Taxable",
    "CGST",
    "SGST",
    "IGST",
    "Total",
    "PDF status",
    "File",
  ]);
  for await (const r of rows
    .find({ auditRunId: run._id, status: "extra_on_file" })
    .sort({ "pdf.invoiceDate": 1, _id: 1 })) {
    const p = r.pdf!;
    const [y, m, d] = (p.invoiceDate ?? "").split("-").map(Number);
    const row = extra.addRow([
      r.vendorName,
      p.invoiceNo,
      p.invoiceDate ? new Date(Date.UTC(y!, m! - 1, d!)) : null,
      p.docType === "credit_note" ? "Credit note" : "Invoice",
      rupees(p.taxable),
      rupees(p.cgst),
      rupees(p.sgst),
      rupees(p.igst),
      rupees(p.total),
      p.parseStatus,
      p.originalName,
    ]);
    row.getCell(3).numFmt = "dd-mm-yyyy";
    for (let c = 5; c <= 9; c++) row.getCell(c).numFmt = MONEY;
  }
  extra.columns.forEach((c, i) => (c.width = [24, 20, 13, 12, 14, 12, 12, 12, 14, 13, 55][i]));

  // ---- Vendors not in sheet
  const vns = wb.addWorksheet("Vendors not in sheet");
  header(vns, ["Vendor", "Bills dated in the sheet's range", "Total value"]);
  for (const v of run.vendorsNotInSheet ?? [])
    vns.addRow([v.name, v.bills, v.total / 100]).getCell(3).numFmt = MONEY;
  vns.columns.forEach((c, i) => (c.width = [34, 30, 16][i]));

  await wb.xlsx.write(out);
}
