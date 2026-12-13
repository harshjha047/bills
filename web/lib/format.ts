const money = new Intl.NumberFormat("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Paise -> "1,23,456.78" (Indian grouping). Credit notes are already negative. */
export const formatPaise = (p: number | null | undefined) =>
  p == null ? "—" : money.format(p / 100);

/** "2025-08-14" -> "14 Aug 2025". */
export const formatDate = (iso: string | null | undefined) =>
  iso
    ? new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      })
    : "—";

export const statusLabel = (s: string | null | undefined) => (s ? s.replace("_", " ") : "—");
export const typeLabel = (t: string | null | undefined) =>
  t === "credit_note"
    ? "Credit note"
    : t === "invoice"
      ? "Invoice"
      : t === "statement"
        ? "Statement"
        : "—";
