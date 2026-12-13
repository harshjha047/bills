import path from "node:path";
import express, { Router } from "express";
import { ObjectId, type Db, type Filter, type Sort } from "mongodb";
import yazl from "yazl";
import { z } from "zod";
import type { Config } from "./config.js";
import { PARSE_STATUSES, type DocumentRecord } from "./db.js";
import { HttpError } from "./errors.js";
import { escapeRegex, toPaise } from "./parsers/util.js";

/** Query strings send "" for an empty input; treat it as absent. */
const opt = <T extends z.ZodType>(s: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), s.optional());
export const objectId = z.string().regex(/^[a-f0-9]{24}$/i, "must be a document id");
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date like 2025-08-14");
export const rupees = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const paise = toPaise(String(v));
  if (paise === null) {
    ctx.addIssue({ code: "custom", message: "must be an amount in rupees, like 2538.18" });
    return z.NEVER;
  }
  return paise;
});
const status = z.enum(PARSE_STATUSES);

export const filterSchema = z.object({
  q: opt(z.string().trim().max(200)),
  vendorId: opt(objectId),
  docType: opt(z.enum(["invoice", "credit_note", "statement"])),
  parseStatus: opt(z.union([status, z.array(status).max(PARSE_STATUSES.length)])),
  dateFrom: opt(isoDate),
  dateTo: opt(isoDate),
  minTotal: opt(rupees),
  maxTotal: opt(rupees),
});
export type SearchFilter = z.infer<typeof filterSchema>;

export function validated<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const msg = r.error.issues.map((i) =>
    i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message,
  );
  throw new HttpError(400, "validation", msg.join("; "));
}

export function buildFilter(f: SearchFilter): Filter<DocumentRecord> {
  const q: Record<string, unknown> = {};
  if (f.q) {
    const re = new RegExp(escapeRegex(f.q), "i"); // user input is always matched literally
    q.$or = [{ invoiceNo: re }, { originalName: re }, { bankRef: re }];
  }
  if (f.vendorId) q.vendorId = new ObjectId(f.vendorId);
  if (f.docType) q.docType = f.docType;
  if (f.parseStatus)
    q.parseStatus = Array.isArray(f.parseStatus) ? { $in: f.parseStatus } : f.parseStatus;
  if (f.dateFrom || f.dateTo) {
    q.invoiceDate = {
      ...(f.dateFrom && { $gte: f.dateFrom }),
      ...(f.dateTo && { $lte: f.dateTo }),
    };
  }
  if (f.minTotal !== undefined || f.maxTotal !== undefined) {
    q.total = {
      ...(f.minTotal !== undefined && { $gte: f.minTotal }),
      ...(f.maxTotal !== undefined && { $lte: f.maxTotal }),
    };
  }
  return q as Filter<DocumentRecord>;
}

const SORTS = [
  "invoiceDate",
  "invoiceNo",
  "vendor",
  "taxable",
  "total",
  "docType",
  "parseStatus",
  "uploadedAt",
] as const;

const listSchema = filterSchema.extend({
  sort: opt(z.enum(SORTS)).default("invoiceDate"),
  order: opt(z.enum(["asc", "desc"])).default("desc"),
  page: opt(z.coerce.number().int().min(1)).default(1),
  pageSize: opt(z.coerce.number().int().min(1).max(200)).default(50),
});

const LIST_FIELDS = {
  vendor: 1,
  vendorId: 1,
  invoiceNo: 1,
  invoiceDate: 1,
  taxable: 1,
  total: 1,
  docType: 1,
  parseStatus: 1,
  originalName: 1,
  uploadedAt: 1,
} as const;

const downloadSchema = z
  .object({
    ids: z.array(objectId).min(1).optional(),
    filter: filterSchema.optional(),
    part: z.coerce.number().int().min(1).optional(),
    plan: z.boolean().optional(),
  })
  .refine((b) => !b.ids !== !b.filter, "Send either ids or filter");

/** Safe, unique entry name: the original name, with " (2)", " (3)"… on collisions (case-insensitive). */
export function zipEntryName(original: string, used: Set<string>) {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const clean = original.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "document.pdf";
  const ext = path.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length);
  let name = clean;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`;
  used.add(name.toLowerCase());
  return name;
}

/** GET / (search) and POST /download, mounted under /api/documents. */
export function searchRouter(db: Db, cfg: Config) {
  const docs = db.collection<DocumentRecord>("documents");
  const router = Router();

  router.get("/", async (req, res) => {
    const p = validated(listSchema, req.query);
    const filter = buildFilter(p);
    const dir = p.order === "asc" ? 1 : -1;
    const [items, total] = await Promise.all([
      docs
        .find(filter, { projection: LIST_FIELDS })
        .sort({ [p.sort]: dir, _id: dir } as Sort)
        .skip((p.page - 1) * p.pageSize)
        .limit(p.pageSize)
        .toArray(),
      docs.countDocuments(filter),
    ]);
    res.json({
      items,
      total,
      page: p.page,
      pageSize: p.pageSize,
      pages: Math.ceil(total / p.pageSize),
    });
  });

  // Also accepts a form post (field "payload" = JSON) so the browser streams the ZIP straight to disk.
  router.post(
    "/download",
    express.urlencoded({ extended: false, limit: "5mb" }),
    async (req, res) => {
      let body: unknown = req.body;
      if (typeof req.body?.payload === "string") {
        try {
          body = JSON.parse(req.body.payload);
        } catch {
          throw new HttpError(400, "validation", "payload is not valid JSON");
        }
      }
      const b = validated(downloadSchema, body);
      const filter: Filter<DocumentRecord> = b.ids
        ? { _id: { $in: b.ids.map((id) => new ObjectId(id)) } }
        : buildFilter(b.filter!);
      const total = await docs.countDocuments(filter);
      const cap = cfg.DOWNLOAD_MAX_FILES;
      const parts = Math.ceil(total / cap);
      if (b.plan) return void res.json({ total, parts, partSize: cap });
      if (!total) throw new HttpError(404, "not_found", "No documents match");
      const part = b.part ?? 1;
      if (part > parts) throw new HttpError(400, "validation", `There are only ${parts} parts`);

      const filename = parts > 1 ? `bills-part-${part}-of-${parts}.zip` : "bills.zip";
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      const zip = new yazl.ZipFile();
      zip.on("error", (err: Error) => {
        req.log.error({ err }, "zip stream failed");
        res.destroy(err);
      });
      zip.outputStream.pipe(res);
      const used = new Set<string>();
      // Stable order (by _id) so parts never overlap. Files are read lazily, one at a time.
      const cursor = docs
        .find(filter, { projection: { originalName: 1, filePath: 1 } })
        .sort({ _id: 1 })
        .skip((part - 1) * cap)
        .limit(cap);
      for await (const d of cursor) {
        // PDFs are already compressed; storing them is faster and barely larger.
        zip.addFile(path.join(cfg.STORE_DIR, d.filePath), zipEntryName(d.originalName, used), {
          compress: false,
        });
      }
      zip.end();
    },
  );

  return router;
}
