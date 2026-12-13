import { createHash } from "node:crypto";
import ExcelJS from "exceljs";

/** A cell reduced to a plain value: formulas give their result, rich text its text, errors null. */
export type Cell = string | number | boolean | Date | null;

export interface Header {
  key: string; // normalised label; a repeated label gets "#2", "#3"… ("amount", "amount#2")
  label: string; // as written in the sheet
  col: number; // 1-based column number
}

export interface RawRow {
  rowNo: number; // Excel row number, as the user sees it
  cells: Record<string, Cell>; // by header key
}

/** Trimmed, case-folded, inner spaces collapsed: "TOTAL PAID " -> "total paid". */
export const normHeader = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

export async function loadWorkbook(data: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(data as unknown as ArrayBuffer);
  return wb;
}

export function cellValue(v: ExcelJS.CellValue): Cell {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === "string") return v.trim() === "" ? null : v;
  if (typeof v === "number" || typeof v === "boolean") return v;
  if ("result" in v) return cellValue((v.result ?? null) as ExcelJS.CellValue); // formula
  if ("richText" in v) return cellValue(v.richText.map((t) => t.text).join(""));
  if ("text" in v) return cellValue(String(v.text)); // hyperlink
  return null; // error values (#N/A…)
}

const textOf = (c: Cell) =>
  c === null ? "" : c instanceof Date ? c.toISOString().slice(0, 10) : String(c).trim();

/**
 * Finds the header row (the first of the top 20 rows with at least three known header names),
 * then reads every row below it.
 */
export function readSheet(
  ws: ExcelJS.Worksheet,
  isKnownHeader: (key: string) => boolean,
  maxRows: number,
) {
  const last = Math.min(ws.rowCount, 20);
  for (let r = 1; r <= last; r++) {
    const labels: { label: string; col: number }[] = [];
    ws.getRow(r).eachCell((cell, col) => {
      const text = textOf(cellValue(cell.value));
      if (text) labels.push({ label: typeof cell.value === "string" ? cell.value : text, col });
    });
    if (labels.filter((l) => isKnownHeader(normHeader(l.label))).length < 3) continue;

    const seen = new Map<string, number>();
    const headers: Header[] = labels.map(({ label, col }) => {
      const base = normHeader(label);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return { key: n === 1 ? base : `${base}#${n}`, label, col };
    });
    if (ws.rowCount - r > maxRows)
      throw new Error(`The sheet has ${ws.rowCount - r} rows; the limit is ${maxRows}`);
    const rows: RawRow[] = [];
    for (let rowNo = r + 1; rowNo <= ws.rowCount; rowNo++) {
      const row = ws.getRow(rowNo);
      const cells: Record<string, Cell> = {};
      for (const h of headers) cells[h.key] = cellValue(row.getCell(h.col).value);
      rows.push({ rowNo, cells });
    }
    return { headerRow: r, headers, rows };
  }
  return null;
}

/** Same set of column names (in any order) -> same fingerprint. */
export const fingerprint = (headers: Header[]) =>
  createHash("sha256")
    .update(
      headers
        .map((h) => h.key)
        .sort()
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 16);

export type Parsed<T> = { value: T | null; error?: string };

/** "493.6545" -> 49365: rounds half away from zero at the paisa using the decimal digits, not floats. */
function decimalToPaise(s: string): number | null {
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[3] ?? "").padEnd(3, "0");
  const paise = Number(m[2]) * 100 + Number(frac.slice(0, 2)) + (frac[2]! >= "5" ? 1 : 0);
  return m[1] && paise !== 0 ? -paise : paise;
}

/** Amount cell -> integer paise. Blank is "not provided" (null), never zero. */
export function amountCell(c: Cell): Parsed<number> {
  if (c === null) return { value: null };
  if (typeof c === "number" && Number.isFinite(c) && Math.abs(c) < 1e12) {
    return { value: decimalToPaise(c.toFixed(6)) }; // toFixed(6) holds every digit Excel stores for money
  }
  if (typeof c === "string") {
    let s = c
      .trim()
      .replace(/[,₹\s]/g, "")
      .replace(/^rs\.?/i, "");
    if (/^\(.*\)$/.test(s)) s = `-${s.slice(1, -1)}`; // accounting negatives: (1,234.00)
    const value = decimalToPaise(s);
    if (value !== null) return { value };
  }
  return { value: null, error: `"${textOf(c)}" is not an amount` };
}

const isoOf = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
    ? dt.toISOString().slice(0, 10)
    : null;
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Date cell -> "YYYY-MM-DD", the calendar date as written; no time zone is ever applied.
 * Accepts date cells, Excel serial numbers, and text like 14-08-2025, 14/08/25, 2025-08-14 or 14-Aug-2025.
 */
export function dateCell(c: Cell): Parsed<string> {
  if (c === null) return { value: null };
  // exceljs gives date cells as UTC midnight of the stored serial, so the UTC parts are the calendar date.
  if (c instanceof Date)
    return { value: isoOf(c.getUTCFullYear(), c.getUTCMonth() + 1, c.getUTCDate()) };
  if (typeof c === "number" && c >= 1 && c < 2958466) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(c) * 86_400_000);
    return { value: isoOf(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()) };
  }
  if (typeof c === "string") {
    const s = c.trim();
    let m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s); // Indian order: day first
    if (m) {
      const y = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      const v = isoOf(y, Number(m[2]), Number(m[1]));
      if (v) return { value: v };
    }
    m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
    if (m) {
      const v = isoOf(Number(m[1]), Number(m[2]), Number(m[3]));
      if (v) return { value: v };
    }
    m = /^(\d{1,2})[-\s]([A-Za-z]{3})[a-z]*[-\s,]+(\d{4})$/.exec(s);
    if (m && MONTHS.includes(m[2]!.toLowerCase())) {
      const v = isoOf(Number(m[3]), MONTHS.indexOf(m[2]!.toLowerCase()) + 1, Number(m[1]));
      if (v) return { value: v };
    }
  }
  return { value: null, error: `"${textOf(c)}" is not a date` };
}

/** Text fields (vendor, invoice number, bank reference). Whole numbers keep no ".0". */
export const textCell = (c: Cell) => (c === null ? null : textOf(c) || null);

/** Invoice numbers compare trimmed, upper-cased and without inner spaces. */
export const invoiceKey = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");
