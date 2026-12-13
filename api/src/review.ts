import { Router } from "express";
import { ObjectId, type AnyBulkWriteOperation, type Db } from "mongodb";
import { z } from "zod";
import type { ReviewReason } from "./analyze.js";
import type { Config } from "./config.js";
import type { DocumentEdit, DocumentRecord } from "./db.js";
import { HttpError } from "./errors.js";
import { isoDate, objectId, rupees, validated } from "./search.js";
import { parseAndSave } from "./store.js";
import type { VendorRecord } from "./vendors.js";

const REASONS = ["unknown_vendor", "validation_failed", "no_text", "unreadable", "other"] as const;
const IN_REVIEW = { parseStatus: { $in: ["needs_review", "failed"] } } as const;

/** The fields a person can correct, and the snapshot kept in the edit history. */
const FIELDS = [
  "vendorId",
  "vendor",
  "docType",
  "invoiceNo",
  "invoiceDate",
  "dueDate",
  "taxable",
  "cgst",
  "sgst",
  "igst",
  "totalTax",
  "total",
  "parseStatus",
  "parseErrors",
] as const;
const snapshot = (d: DocumentRecord) => Object.fromEntries(FIELDS.map((f) => [f, d[f] ?? null]));

const money = rupees.nullable().optional();
const approveSchema = z.object({
  fields: z.object({
    vendorId: objectId,
    docType: z.enum(["invoice", "credit_note", "statement"]),
    invoiceNo: z.string().trim().max(60).optional(),
    invoiceDate: isoDate.optional(),
    dueDate: isoDate.nullable().optional(),
    taxable: money,
    cgst: money,
    sgst: money,
    igst: money,
    total: money,
  }),
  approveAnyway: z.boolean().default(false),
  note: z.string().trim().max(500).optional(),
});

const listSchema = z.object({
  reason: z.preprocess((v) => (v === "" ? undefined : v), z.enum(REASONS).optional()),
  vendorId: z.preprocess((v) => (v === "" ? undefined : v), objectId.optional()),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const rupeesText = (p: number) => (p / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 });

export function reviewRouter(db: Db, cfg: Config) {
  const docs = db.collection<DocumentRecord>("documents");
  const router = Router();

  const load = async (raw: string | undefined) => {
    if (!/^[a-f0-9]{24}$/i.test(raw ?? ""))
      throw new HttpError(400, "validation", "Invalid document id");
    const d = await docs.findOne({ _id: new ObjectId(raw) });
    if (!d) throw new HttpError(404, "not_found", "Document not found");
    return d;
  };
  const vendorById = async (id: string) => {
    const v = await db.collection<VendorRecord>("vendors").findOne({ _id: new ObjectId(id) });
    if (!v) throw new HttpError(400, "validation", "vendorId: no such vendor");
    return v;
  };

  /** Documents a person must look at, with a count per reason. Older records without a reason count as "other". */
  router.get("/", async (req, res) => {
    const p = validated(listSchema, req.query);
    const base: Record<string, unknown> = { ...IN_REVIEW };
    if (p.vendorId) base.vendorId = new ObjectId(p.vendorId);
    const filter = { ...base };
    if (p.reason) filter.reviewReason = p.reason === "other" ? { $in: ["other", null] } : p.reason;
    const [items, total, byReason] = await Promise.all([
      docs
        .find(filter, {
          projection: {
            originalName: 1,
            vendor: 1,
            vendorId: 1,
            docType: 1,
            invoiceNo: 1,
            invoiceDate: 1,
            total: 1,
            parseStatus: 1,
            parseErrors: 1,
            reviewReason: 1,
            uploadedAt: 1,
          },
        })
        .sort({ uploadedAt: 1, _id: 1 })
        .skip((p.page - 1) * p.pageSize)
        .limit(p.pageSize)
        .toArray(),
      docs.countDocuments(filter),
      docs
        .aggregate<{ _id: ReviewReason | null; n: number }>([
          { $match: base },
          { $group: { _id: "$reviewReason", n: { $sum: 1 } } },
        ])
        .toArray(),
    ]);
    const counts: Record<string, number> = Object.fromEntries(REASONS.map((r) => [r, 0]));
    for (const c of byReason) counts[c._id ?? "other"]! += c.n;
    res.json({
      items,
      total,
      page: p.page,
      pageSize: p.pageSize,
      pages: Math.ceil(total / p.pageSize),
      counts,
    });
  });

  /**
   * Saves a person's values and marks the document ok and manually verified. Taxable + taxes must equal the
   * total within the tolerance, unless approved anyway with a note. The parsed values stay in the history.
   */
  router.post("/:id/approve", async (req, res) => {
    const d = await load(req.params.id);
    const b = validated(approveSchema, req.body);
    const f = b.fields;
    const vendor = await vendorById(f.vendorId);
    const statement = f.docType === "statement";
    if (!statement) {
      const missing = (["invoiceNo", "invoiceDate", "total"] as const).filter(
        (k) => f[k] === undefined || f[k] === null || f[k] === "",
      );
      if (missing.length) throw new HttpError(400, "validation", `Fill in: ${missing.join(", ")}`);
    }
    let problem: string | null = null;
    if (statement) problem = "A statement that did not reconcile";
    else if (f.taxable != null && f.total != null) {
      const sum = f.taxable + (f.cgst ?? 0) + (f.sgst ?? 0) + (f.igst ?? 0);
      if (Math.abs(sum - f.total) > cfg.tolerances.amountPaise) {
        problem = `Taxable + taxes = ${rupeesText(sum)}, but the total is ${rupeesText(f.total)}`;
      }
    }
    if (problem && !b.approveAnyway) {
      throw new HttpError(
        409,
        "needs_confirmation",
        `${problem}. Approve anyway, with a note, if this is right.`,
      );
    }
    if (problem && (b.note?.length ?? 0) < 3)
      throw new HttpError(400, "validation", "Approving anyway needs a short note");

    const after: Partial<DocumentRecord> = {
      vendorId: vendor._id!,
      vendor: vendor.name,
      docType: f.docType,
      ...(!statement && {
        invoiceNo: f.invoiceNo!.trim().toUpperCase(),
        invoiceDate: f.invoiceDate!,
        dueDate: f.dueDate ?? null,
        taxable: f.taxable ?? null,
        cgst: f.cgst ?? null,
        sgst: f.sgst ?? null,
        igst: f.igst ?? null,
        totalTax:
          f.cgst == null && f.sgst == null && f.igst == null
            ? null
            : (f.cgst ?? 0) + (f.sgst ?? 0) + (f.igst ?? 0),
        total: f.total!,
      }),
      parseStatus: "ok",
      parseErrors: [],
    };
    const edit: DocumentEdit = {
      at: new Date(),
      action: "approve",
      before: snapshot(d),
      after: after as Record<string, unknown>,
      ...(b.note && { note: b.note }),
    };
    await docs.updateOne(
      { _id: d._id },
      { $set: { ...after, manuallyVerified: true, reviewReason: null }, $push: { edits: edit } },
    );
    res.json(await docs.findOne({ _id: d._id }, { projection: { rawText: 0 } }));
  });

  /** Runs the parsers again on this file (e.g. after a vendor was added), keeping the old values in the history. */
  router.post("/:id/reparse", async (req, res) => {
    const d = await load(req.params.id);
    await parseAndSave(db, cfg, d._id!);
    const now = (await docs.findOne({ _id: d._id }))!;
    const edit: DocumentEdit = {
      at: new Date(),
      action: "reparse",
      before: snapshot(d),
      after: snapshot(now),
    };
    await docs.updateOne({ _id: d._id }, { $push: { edits: edit } });
    res.json({
      parseStatus: now.parseStatus,
      parseErrors: now.parseErrors,
      changed: now.parseStatus !== d.parseStatus,
    });
  });

  /** Sets the vendor of several documents at once (fields and status are left for review). */
  router.post("/assign-vendor", async (req, res) => {
    const b = validated(
      z.object({ ids: z.array(objectId).min(1).max(1000), vendorId: objectId }),
      req.body,
    );
    const vendor = await vendorById(b.vendorId);
    const found = await docs.find({ _id: { $in: b.ids.map((i) => new ObjectId(i)) } }).toArray();
    if (found.length !== new Set(b.ids).size)
      throw new HttpError(404, "not_found", "Some documents were not found");
    const at = new Date();
    const ops: AnyBulkWriteOperation<DocumentRecord>[] = found.map((d) => ({
      updateOne: {
        filter: { _id: d._id },
        update: {
          $set: { vendorId: vendor._id!, vendor: vendor.name },
          $push: {
            edits: {
              at,
              action: "assign_vendor",
              before: { vendorId: d.vendorId ?? null, vendor: d.vendor ?? null },
              after: { vendorId: vendor._id!, vendor: vendor.name },
            },
          },
        },
      },
    }));
    await docs.bulkWrite(ops);
    res.json({ updated: found.length });
  });

  return router;
}
