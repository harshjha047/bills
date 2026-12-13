import { Router } from "express";
import { ObjectId, type Db } from "mongodb";
import { z } from "zod";
import type { Header } from "./excel.js";
import { HttpError } from "./errors.js";
import { validated } from "./search.js";

export const FIELDS = [
  "invoiceDate",
  "vendor",
  "invoiceNo",
  "taxable",
  "cgst",
  "sgst",
  "igst",
  "total",
  "tds",
  "totalPaid",
  "bankRef",
  "bankDate",
  "bankAmount",
] as const;
export type Field = (typeof FIELDS)[number];
/** Plus `vendor`, unless the mapping fixes one vendor for the whole sheet. Other fields are checked when mapped. */
export const REQUIRED: Field[] = ["invoiceDate", "invoiceNo", "total"];
export type ColumnMap = Partial<Record<Field, string>>; // field -> header key

export const FIELD_LABELS: Record<Field, string> = {
  invoiceDate: "Invoice date",
  vendor: "Vendor",
  invoiceNo: "Invoice number",
  taxable: "Taxable amount",
  cgst: "CGST",
  sgst: "SGST/UTGST",
  igst: "IGST",
  total: "Invoice total",
  tds: "TDS",
  totalPaid: "Total paid",
  bankRef: "Bank reference",
  bankDate: "Bank date",
  bankAmount: "Bank amount",
};

/** Normalised header names per field, most specific first. */
const SYNONYMS: Record<Field, string[]> = {
  invoiceDate: [
    "invoice date",
    "inv date",
    "inv. date",
    "bill date",
    "issue date",
    "invoice dt",
    "date",
  ],
  vendor: [
    "particulars",
    "vendor",
    "vendor name",
    "party",
    "party name",
    "supplier",
    "supplier name",
  ],
  invoiceNo: [
    "csin",
    "invoice no",
    "invoice no.",
    "invoice number",
    "inv no",
    "inv no.",
    "bill no",
    "bill no.",
    "bill number",
    "invoice id",
    "id",
  ],
  taxable: ["amount", "taxable", "taxable value", "taxable amount", "basic", "basic amount"],
  cgst: ["cgst", "cgst amount"],
  sgst: ["sgst", "sgst/utgst", "utgst", "sgst amount"],
  igst: ["igst", "igst amount"],
  total: ["total", "invoice total", "invoice amount", "total amount", "gross amount"],
  tds: ["tds", "tds amount"],
  totalPaid: ["total paid", "net paid", "amount paid", "paid"],
  bankRef: ["bank refe", "bank ref", "bank ref.", "bank reference", "utr", "utr no"],
  bankDate: ["bank date", "payment date", "paid on"],
  // In the purchase sheet the second "Amount" column is the bank payment amount.
  bankAmount: ["bank amount", "payment amount", "amount#2"],
};
const KNOWN = new Set(
  Object.values(SYNONYMS)
    .flat()
    .map((s) => s.replace(/#\d+$/, "")),
);
export const isKnownHeader = (key: string) => KNOWN.has(key);

export function proposeMapping(headers: Header[]): ColumnMap {
  const keys = new Set(headers.map((h) => h.key));
  const used = new Set<string>();
  const map: ColumnMap = {};
  for (const field of FIELDS) {
    const key = SYNONYMS[field].find((s) => keys.has(s) && !used.has(s));
    if (key) {
      map[field] = key;
      used.add(key);
    }
  }
  // A sheet with one amount and no tax columns (e.g. Extreme IX): that amount is also the total.
  if (!map.total && map.taxable && !map.cgst && !map.sgst && !map.igst) map.total = map.taxable;
  return map;
}

/** Problems with a mapping for these headers, in plain words; empty means usable. */
export function mappingProblems(
  columns: ColumnMap,
  fixedVendorId: string | null,
  headers: Header[],
) {
  const keys = new Set(headers.map((h) => h.key));
  const problems: string[] = [];
  for (const f of REQUIRED)
    if (!columns[f]) problems.push(`Choose a column for ${FIELD_LABELS[f]}`);
  if (!columns.vendor && !fixedVendorId)
    problems.push("Choose a vendor column, or one vendor for the whole sheet");
  for (const [f, key] of Object.entries(columns)) {
    if (key && !keys.has(key))
      problems.push(`${FIELD_LABELS[f as Field]}: the sheet has no column "${key}"`);
  }
  return problems;
}

export interface MappingRecord {
  _id?: ObjectId;
  name: string;
  fingerprint: string;
  columns: ColumnMap;
  fixedVendorId: ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export const columnsSchema = z.partialRecord(z.enum(FIELDS), z.string().min(1).max(200));
const objectId = z.string().regex(/^[a-f0-9]{24}$/i, "must be an id");
const saveSchema = z.object({
  name: z.string().trim().min(1).max(100),
  fingerprint: z.string().regex(/^[a-f0-9]{16}$/, "must be a sheet fingerprint"),
  columns: columnsSchema,
  fixedVendorId: objectId.nullable().optional(),
});

/** The most recently saved mapping for this sheet layout. */
export const savedMappingFor = (db: Db, fingerprint: string) =>
  db
    .collection<MappingRecord>("columnMappings")
    .findOne({ fingerprint }, { sort: { updatedAt: -1 } });

export function mappingsRouter(db: Db) {
  const mappings = db.collection<MappingRecord>("columnMappings");
  const router = Router();

  router.get("/", async (req, res) => {
    const fp = typeof req.query.fingerprint === "string" ? req.query.fingerprint : undefined;
    const items = await mappings
      .find(fp ? { fingerprint: fp } : {})
      .sort({ updatedAt: -1 })
      .limit(100)
      .toArray();
    res.json({ items });
  });

  /** Saves by name: saving the same name again updates that mapping. */
  router.post("/", async (req, res) => {
    const b = validated(saveSchema, req.body);
    const fixedVendorId = b.fixedVendorId ? new ObjectId(b.fixedVendorId) : null;
    if (fixedVendorId && !(await db.collection("vendors").countDocuments({ _id: fixedVendorId }))) {
      throw new HttpError(400, "validation", "fixedVendorId: no such vendor");
    }
    const now = new Date();
    const saved = await mappings.findOneAndUpdate(
      { name: b.name },
      {
        $set: { fingerprint: b.fingerprint, columns: b.columns, fixedVendorId, updatedAt: now },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true, returnDocument: "after" },
    );
    res.json(saved);
  });

  return router;
}
