/** Amount as printed, e.g. "-1,318.35" or "2538". */
export const AMOUNT = String.raw`-?[\d,]+\.\d{2}`;

/** "2,538.18" -> 253818. Integer maths only, so no float rounding. Returns null if not an amount. */
export function toPaise(s: string): number | null {
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s.trim().replace(/,/g, ""));
  if (!m) return null;
  const paise = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return m[1] ? -paise : paise;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** "14-AUG-2025" or "14-Aug-2025" -> "2025-08-14"; null if not a real date. */
export function toIsoDate(s: string): string | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]!.toUpperCase());
  const d = new Date(Date.UTC(Number(m[3]), month, Number(m[1])));
  if (month < 0 || d.getUTCDate() !== Number(m[1])) return null;
  return d.toISOString().slice(0, 10);
}

export const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

export const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/;

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** First capture group of `re` in `text`, trimmed, or null. */
export function match(text: string, re: RegExp): string | null {
  return re.exec(text)?.[1]?.trim() || null;
}

/** Day, month, year -> "YYYY-MM-DD"; two-digit years are 20yy. Null if not a real date. */
export function isoFromParts(day: number, month: number, year: number): string | null {
  const y = year < 100 ? 2000 + year : year;
  const d = new Date(Date.UTC(y, month - 1, day));
  return d.getUTCFullYear() === y && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
    ? d.toISOString().slice(0, 10)
    : null;
}

/** "01-07-2025", "01.04.2025", "01-08-25", "1-Aug-25" -> ISO date (day first, as written in India). */
export function dayFirstDate(s: string): string | null {
  const t = s.trim();
  let m = /^(\d{1,2})[-./](\d{1,2})[-./](\d{2}|\d{4})$/.exec(t);
  if (m) return isoFromParts(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(t);
  if (m) {
    const month = [
      "JAN",
      "FEB",
      "MAR",
      "APR",
      "MAY",
      "JUN",
      "JUL",
      "AUG",
      "SEP",
      "OCT",
      "NOV",
      "DEC",
    ].indexOf(m[2]!.toUpperCase());
    return month < 0 ? null : isoFromParts(Number(m[1]), month + 1, Number(m[3]));
  }
  return null;
}
