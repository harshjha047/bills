import { createHash } from "node:crypto";
import type { Db } from "mongodb";
import type { DocumentRecord } from "./db.js";

/** One CSV field: quoted when needed, and a leading = + - @ is defused so Excel never runs it. */
const field = (v: unknown) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@]/.test(s) && !/^-?\d/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (rows: unknown[][]) =>
  rows.map((r) => r.map(field).join(",")).join("\r\n") + "\r\n";

/**
 * A layout's fingerprint: the first lines of page 1 with digits removed, so bills from the same template
 * (different numbers, same labels) share it. Returns the hash and the text it was built from.
 */
export function layoutSignature(rawText: string, lines = 6) {
  const head = (rawText.split("\f")[0] ?? "")
    .split("\n")
    .map((l) =>
      l
        .replace(/\d[\d.,:/-]*/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase(),
    )
    .filter((l) => l.replace(/[^a-z]/g, "").length > 1)
    .slice(0, lines)
    .join(" | ");
  return { signature: createHash("sha1").update(head).digest("hex").slice(0, 10), head };
}

/** Reasons carry amounts and row numbers; replacing digits lets the same problem be counted once. */
export const reasonKind = (r: string) => r.replace(/\d[\d,.]*/g, "#");

export interface LayoutGroup {
  vendor: string;
  signature: string;
  count: number;
  example: string;
  head: string;
  reasons: [string, number][];
}

const top = (m: Map<string, number>, n: number) =>
  [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

/** Per-vendor status counts with top reasons, and the non-ok documents grouped by layout. */
export async function parseQuality(db: Db) {
  const docs = db.collection<DocumentRecord>("documents");
  const vendors = new Map<
    string,
    { counts: Record<string, number>; reasons: Map<string, number> }
  >();
  const groups = new Map<string, LayoutGroup & { reasonMap: Map<string, number> }>();
  const cursor = docs.find(
    {},
    { projection: { vendor: 1, parseStatus: 1, parseErrors: 1, rawText: 1, originalName: 1 } },
  );
  for await (const d of cursor) {
    const vendor = d.vendor ?? "(unknown)";
    const v = vendors.get(vendor) ?? { counts: {}, reasons: new Map<string, number>() };
    vendors.set(vendor, v);
    v.counts[d.parseStatus] = (v.counts[d.parseStatus] ?? 0) + 1;
    if (d.parseStatus === "ok") continue;
    const kinds = [...new Set((d.parseErrors ?? []).map(reasonKind))];
    for (const k of kinds) bump(v.reasons, k);
    const { signature, head } = layoutSignature(d.rawText ?? "");
    const key = `${vendor}\u0000${signature}`;
    const g = groups.get(key) ?? {
      vendor,
      signature,
      count: 0,
      example: d.originalName,
      head,
      reasons: [],
      reasonMap: new Map<string, number>(),
    };
    groups.set(key, g);
    g.count++;
    for (const k of kinds) bump(g.reasonMap, k);
  }
  const byVendor = [...vendors.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([vendor, { counts, reasons }]) => {
      const total = Object.values(counts).reduce((s, n) => s + n, 0);
      return {
        vendor,
        counts,
        total,
        okPct: total ? (100 * (counts.ok ?? 0)) / total : 0,
        reasons: top(reasons, 5),
      };
    });
  const layoutGroups: LayoutGroup[] = [...groups.values()]
    .sort((a, b) => b.count - a.count || a.vendor.localeCompare(b.vendor))
    .map(({ reasonMap, ...g }) => ({ ...g, reasons: top(reasonMap, 3) }));
  return { byVendor, layoutGroups };
}

const STATUSES = ["ok", "needs_review", "failed", "pending"] as const;

export function qualityCsv(q: Awaited<ReturnType<typeof parseQuality>>) {
  return toCsv([
    ["vendor", ...STATUSES, "total", "ok_pct", "top_reasons"],
    ...q.byVendor.map((v) => [
      v.vendor,
      ...STATUSES.map((s) => v.counts[s] ?? 0),
      v.total,
      v.okPct.toFixed(2),
      v.reasons.map(([r, n]) => `${n}x ${r}`).join(" | "),
    ]),
  ]);
}

export function groupsCsv(groups: LayoutGroup[]) {
  return toCsv([
    [
      "vendor",
      "layout_signature",
      "count",
      "example_file",
      "first_lines_without_digits",
      "top_reasons",
    ],
    ...groups.map((g) => [
      g.vendor,
      g.signature,
      g.count,
      g.example,
      g.head,
      g.reasons.map(([r, n]) => `${n}x ${r}`).join(" | "),
    ]),
  ]);
}

const rs = (p: number | null | undefined) =>
  p === null || p === undefined ? "" : (p / 100).toFixed(2);

/** n random ok documents per vendor with their extracted fields (no raw text), for checking by eye. */
export async function verificationSample(db: Db, n: number) {
  const docs = db.collection<DocumentRecord>("documents");
  const vendors = (await docs.distinct("vendor", { parseStatus: "ok" })).filter(Boolean).sort();
  const header = [
    "vendor",
    "file",
    "stored_as",
    "doc_type",
    "bill_no",
    "bill_date",
    "due_date",
    "taxable",
    "cgst",
    "sgst",
    "igst",
    "total_tax",
    "total",
    "customer_gstin",
    "vendor_gstin",
    "place_of_supply",
    "bank_ref",
    "line_items",
    "period_from",
    "period_to",
    "opening_balance",
    "balance_due",
    "warnings",
  ];
  const rows: unknown[][] = [header];
  for (const vendor of vendors) {
    const picked = await docs
      .aggregate<DocumentRecord>([
        { $match: { vendor, parseStatus: "ok" } },
        { $sample: { size: n } },
        { $project: { rawText: 0 } },
      ])
      .toArray();
    for (const d of picked.sort((a, b) => a.originalName.localeCompare(b.originalName))) {
      rows.push([
        vendor,
        d.originalName,
        d.filePath,
        d.docType,
        d.invoiceNo,
        d.invoiceDate,
        d.dueDate,
        rs(d.taxable),
        rs(d.cgst),
        rs(d.sgst),
        rs(d.igst),
        rs(d.totalTax),
        rs(d.total),
        d.customerGstin,
        d.vendorGstin,
        d.placeOfSupply,
        d.bankRef,
        d.lineItems?.length ?? 0,
        d.periodFrom,
        d.periodTo,
        rs(d.openingBalance),
        rs(d.balanceDue),
        (d.warnings ?? []).join("; "),
      ]);
    }
  }
  return { csv: toCsv(rows), rows: rows.length - 1, vendors };
}
