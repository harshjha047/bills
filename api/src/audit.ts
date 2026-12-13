import { access, mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import busboy from "busboy";
import type ExcelJS from "exceljs";
import { Router, type Request } from "express";
import { ObjectId, type Db } from "mongodb";
import type { Logger } from "pino";
import { z } from "zod";
import {
  STATUSES,
  checkRow,
  statusOf,
  type Issue,
  type PdfValues,
  type SheetValues,
  type Status,
  type Tolerances,
} from "./audit-checks.js";
import { writeReport } from "./audit-report.js";
import type { Config } from "./config.js";
import type { DocumentRecord, StatementLineRecord } from "./db.js";
import { HttpError } from "./errors.js";
import {
  amountCell,
  dateCell,
  fingerprint,
  invoiceKey,
  loadWorkbook,
  normHeader,
  readSheet,
  textCell,
  type Cell,
  type Header,
  type RawRow,
} from "./excel.js";
import { openZip, readEntries } from "./ingest.js";
import {
  FIELDS,
  FIELD_LABELS,
  REQUIRED,
  columnsSchema,
  isKnownHeader,
  mappingProblems,
  proposeMapping,
  savedMappingFor,
  type ColumnMap,
  type Field,
  type MappingRecord,
} from "./mapping.js";
import { escapeRegex } from "./parsers/util.js";
import { validated } from "./search.js";
import { isZip, receive, type Received } from "./store.js";
import { vendorIndex, vendorKey, type VendorRecord } from "./vendors.js";

export type RowStatus = Status | "extra_on_file";

export interface AuditRun {
  _id: ObjectId;
  createdAt: Date;
  finishedAt?: Date;
  durationMs?: number;
  status: "running" | "done" | "failed";
  error?: string;
  file: { sha256: string; filePath: string; originalName: string; sizeBytes: number };
  sheetName: string;
  headers: Header[];
  mapping: {
    mappingId: ObjectId | null;
    name: string | null;
    columns: ColumnMap;
    fixedVendorId: ObjectId | null;
    fixedVendorName: string | null;
  };
  fingerprint: string;
  tolerances: Tolerances;
  progress: { done: number; total: number };
  counts: Partial<Record<RowStatus, number>>;
  skipped: { rowNo: number; reason: string }[];
  dateRange: { from: string; to: string } | null;
  /** Vendors with bills dated inside the sheet's range but no row in the sheet. */
  vendorsNotInSheet?: { vendorId: ObjectId; name: string; bills: number; total: number }[];
}

export interface AuditRow {
  _id?: ObjectId;
  auditRunId: ObjectId;
  rowNo: number | null; // null for "extra_on_file"
  status: RowStatus;
  issues: Issue[];
  values: Record<string, Cell>; // the row's original cells, by header key
  vendorName: string | null;
  vendorId: ObjectId | null;
  invoiceNo: string | null;
  invoiceNoKey: string | null;
  sheet: SheetValues | null;
  pdf: PdfValues | null;
}

const BATCH = 1000;

/** Reads the mapped fields of one row. Unreadable cells become issues, never silent zeros. */
function extract(raw: RawRow, columns: ColumnMap) {
  const get = (f: Field) => (columns[f] ? (raw.cells[columns[f]!] ?? null) : null);
  const readErrors: Issue[] = [];
  const amount = (f: Field) => {
    const r = amountCell(get(f));
    if (r.error)
      readErrors.push({
        code: "arithmetic_error",
        field: f,
        message: `${FIELD_LABELS[f]}: ${r.error}`,
      });
    return r.value;
  };
  const invoiceDate = dateCell(get("invoiceDate"));
  const s: SheetValues = {
    invoiceDate: invoiceDate.value,
    vendor: textCell(get("vendor")),
    invoiceNo: textCell(get("invoiceNo")),
    taxable: amount("taxable"),
    cgst: amount("cgst"),
    sgst: amount("sgst"),
    igst: amount("igst"),
    total: amount("total"),
    tds: amount("tds"),
    totalPaid: amount("totalPaid"),
    // Bank data is only carried through to the report in this phase, never validated.
    bankRef: textCell(get("bankRef")),
    bankDate: dateCell(get("bankDate")).value,
    bankAmount: amountCell(get("bankAmount")).value,
  };
  if (invoiceDate.error)
    readErrors.push({
      code: "date_mismatch",
      field: "invoiceDate",
      message: `Invoice date: ${invoiceDate.error}`,
    });
  else if (!s.invoiceDate && s.invoiceNo)
    readErrors.push({
      code: "date_mismatch",
      field: "invoiceDate",
      message: "Invoice date is blank",
    });
  return { s, readErrors };
}

/** Why a row is not audited, or null. Skipped rows are listed in the report summary. */
function skipReason(raw: RawRow, s: SheetValues) {
  const cells = Object.values(raw.cells);
  if (cells.every((c) => c === null)) return "Blank row";
  const hasAmounts = [s.taxable, s.cgst, s.sgst, s.igst, s.total, s.tds, s.totalPaid].some(
    (v) => v !== null,
  );
  const saysTotal = cells.some(
    (c) => typeof c === "string" && /^(grand )?totals?:?$/.test(normHeader(c)),
  );
  if (!s.invoiceNo && !s.invoiceDate && saysTotal) return "Totals row";
  if (!s.invoiceNo && !hasAmounts) return "No invoice number and no amounts";
  return null;
}

const toPdfValues = (d: DocumentRecord): PdfValues => ({
  documentId: d._id!.toHexString(),
  originalName: d.originalName,
  invoiceNo: d.invoiceNo!,
  invoiceDate: d.invoiceDate ?? null,
  docType: d.docType ?? null,
  taxable: d.taxable ?? null,
  cgst: d.cgst ?? null,
  sgst: d.sgst ?? null,
  igst: d.igst ?? null,
  total: d.total ?? null,
  parseStatus: d.parseStatus,
  parseErrors: d.parseErrors ?? [],
});
const STATUS_RANK: Record<string, number> = { ok: 0, needs_review: 1 };

export async function runAudit(db: Db, cfg: Config, id: ObjectId) {
  const runs = db.collection<AuditRun>("auditRuns");
  const rowsCol = db.collection<AuditRow>("auditRows");
  const run = await runs.findOne({ _id: id });
  if (!run) return;
  const started = Date.now();
  await rowsCol.deleteMany({ auditRunId: id }); // a resumed run starts over

  const wb = await loadWorkbook(await readFile(path.join(cfg.STORE_DIR, run.file.filePath)));
  const ws = wb.getWorksheet(run.sheetName);
  const sheet = ws && readSheet(ws, isKnownHeader, cfg.AUDIT_MAX_ROWS);
  if (!sheet) throw new Error(`Sheet "${run.sheetName}" or its header row is missing`);
  const { columns } = run.mapping;

  const vendors = await vendorIndex(db);
  const byId = new Map([...vendors.values()].map((v) => [v._id!.toHexString(), v]));
  const fixed = run.mapping.fixedVendorId
    ? (byId.get(run.mapping.fixedVendorId.toHexString()) ?? null)
    : null;

  // 1. Read rows, skip blanks and totals, resolve vendors.
  const skipped: AuditRun["skipped"] = [];
  const rows: {
    raw: RawRow;
    s: SheetValues;
    readErrors: Issue[];
    vendor: VendorRecord | null;
    key: string | null;
  }[] = [];
  for (const raw of sheet.rows) {
    const { s, readErrors } = extract(raw, columns);
    const reason = skipReason(raw, s);
    if (reason) {
      skipped.push({ rowNo: raw.rowNo, reason });
      continue;
    }
    const vendor = run.mapping.fixedVendorId
      ? fixed
      : s.vendor
        ? (vendors.get(vendorKey(s.vendor)) ?? null)
        : null;
    const vendorPart = vendor ? vendor._id!.toHexString() : `name:${vendorKey(s.vendor ?? "")}`;
    rows.push({
      raw,
      s,
      readErrors,
      vendor,
      key: s.invoiceNo ? `${vendorPart}|${invoiceKey(s.invoiceNo)}` : null,
    });
  }
  await runs.updateOne(
    { _id: id },
    { $set: { progress: { done: 0, total: rows.length }, skipped } },
  );

  // 2. Duplicates: same vendor and invoice number on more than one row.
  const rowsByKey = new Map<string, number[]>();
  for (const r of rows)
    if (r.key) rowsByKey.set(r.key, [...(rowsByKey.get(r.key) ?? []), r.raw.rowNo]);

  // 3. Candidates in two queries: bills of the sheet's document vendors, and invoice/credit-note lines of
  //    the statements of its statement vendors. Keyed by vendor and invoice number, like the rows.
  const sheetVendorIds = [
    ...new Set(rows.flatMap((r) => (r.vendor ? [r.vendor._id!.toHexString()] : []))),
  ];
  const checkable = (source: VendorRecord["matchSource"]) =>
    sheetVendorIds
      .filter((v) => byId.get(v)?.hasParser && (byId.get(v)!.matchSource ?? "document") === source)
      .map((v) => new ObjectId(v));
  const documents = db.collection<DocumentRecord>("documents");
  const docs = new Map<string, DocumentRecord>();
  const bills = documents.find(
    {
      vendorId: { $in: checkable("document") },
      invoiceNo: { $ne: null },
      docType: { $ne: "statement" },
    },
    { projection: { rawText: 0, lineItems: 0, edits: 0 } },
  );
  for await (const d of bills) {
    const key = `${d.vendorId!.toHexString()}|${invoiceKey(d.invoiceNo!)}`;
    const cur = docs.get(key);
    // The same bill stored twice (different bytes): prefer a cleanly parsed, then the newest copy.
    const better =
      !cur ||
      (STATUS_RANK[d.parseStatus] ?? 2) < (STATUS_RANK[cur.parseStatus] ?? 2) ||
      ((STATUS_RANK[d.parseStatus] ?? 2) === (STATUS_RANK[cur.parseStatus] ?? 2) &&
        d.uploadedAt > cur.uploadedAt);
    if (better) docs.set(key, d);
  }
  const statements = new Map(
    (
      await documents
        .find(
          { vendorId: { $in: checkable("statement") }, docType: "statement" },
          { projection: { originalName: 1, parseStatus: 1, parseErrors: 1, uploadedAt: 1 } },
        )
        .toArray()
    ).map((d) => [d._id!.toHexString(), d]),
  );
  const lines = new Map<string, PdfValues & { uploadedAt: Date }>();
  const statementRows = db.collection<StatementLineRecord>("statementLines").find({
    documentId: { $in: [...statements.values()].map((d) => d._id!) },
    type: { $in: ["invoice", "credit_note"] },
    number: { $ne: null },
  });
  for await (const l of statementRows) {
    const st = statements.get(l.documentId.toHexString())!;
    const key = `${l.vendorId!.toHexString()}|${invoiceKey(l.number!)}`;
    // An invoice on several statements (e.g. a newer download): the newest statement wins.
    if ((lines.get(key)?.uploadedAt ?? 0) > st.uploadedAt) continue;
    lines.set(key, {
      documentId: st._id!.toHexString(),
      originalName: st.originalName,
      invoiceNo: l.number!,
      invoiceDate: l.date,
      docType: l.type === "credit_note" ? "credit_note" : "invoice",
      taxable: null,
      cgst: null,
      sgst: null,
      igst: null,
      total: l.amount,
      parseStatus: st.parseStatus,
      parseErrors: st.parseErrors ?? [],
      uploadedAt: st.uploadedAt,
    });
  }
  const pdfOf = (key: string): PdfValues | null => {
    const d = docs.get(key);
    if (d) return toPdfValues(d);
    const l = lines.get(key);
    if (!l) return null;
    const { uploadedAt: _u, ...pdf } = l;
    return pdf;
  };
  const mapped = Object.fromEntries(FIELDS.map((f) => [f, Boolean(columns[f])]));

  // 4. Check every row; write in batches with progress.
  const counts: AuditRun["counts"] = {};
  const count = (s: RowStatus) => (counts[s] = (counts[s] ?? 0) + 1);
  let batch: AuditRow[] = [];
  const flush = async (done: number) => {
    if (batch.length) await rowsCol.insertMany(batch);
    batch = [];
    await runs.updateOne({ _id: id }, { $set: { "progress.done": done } });
  };
  for (const [i, r] of rows.entries()) {
    const pdf = r.key && r.vendor?.hasParser ? pdfOf(r.key) : null;
    const issues = checkRow(r.s, {
      vendor: r.vendor,
      doc: pdf,
      duplicateRows: r.key ? rowsByKey.get(r.key)!.filter((n) => n !== r.raw.rowNo) : [],
      readErrors: r.readErrors,
      tolerances: run.tolerances,
      mapped,
    });
    const status = statusOf(issues);
    count(status);
    batch.push({
      auditRunId: id,
      rowNo: r.raw.rowNo,
      status,
      issues,
      values: r.raw.cells,
      vendorName: r.vendor?.name ?? r.s.vendor,
      vendorId: r.vendor?._id ?? null,
      invoiceNo: r.s.invoiceNo,
      invoiceNoKey: r.s.invoiceNo ? invoiceKey(r.s.invoiceNo) : null,
      sheet: r.s,
      pdf,
    });
    if (batch.length === BATCH) await flush(i + 1);
  }

  // 5. Bills (or statement lines) of the sheet's vendors, dated within its range, that no row mentions.
  const dates = rows.flatMap((r) => (r.s.invoiceDate ? [r.s.invoiceDate] : [])).sort();
  const dateRange = dates.length ? { from: dates[0]!, to: dates.at(-1)! } : null;
  const inRange = (d: string | null | undefined) =>
    !!d && !!dateRange && d >= dateRange.from && d <= dateRange.to;
  for (const key of new Set([...docs.keys(), ...lines.keys()])) {
    const pdf = pdfOf(key)!;
    if (rowsByKey.has(key) || !inRange(pdf.invoiceDate)) continue;
    count("extra_on_file");
    const vendorId = new ObjectId(key.split("|")[0]);
    const fromStatement = !docs.has(key);
    batch.push({
      auditRunId: id,
      rowNo: null,
      status: "extra_on_file",
      issues: [
        {
          code: "extra_on_file",
          message: fromStatement
            ? "On the statement, but no row of the sheet lists it"
            : "On file, but no row of the sheet lists this bill",
        },
      ],
      values: {},
      vendorName: byId.get(vendorId.toHexString())?.name ?? null,
      vendorId,
      invoiceNo: pdf.invoiceNo,
      invoiceNoKey: invoiceKey(pdf.invoiceNo),
      sheet: null,
      pdf,
    });
  }
  await flush(rows.length);

  // 6. Vendors with bills (or statement invoices) dated inside the range but no row in the sheet.
  const vendorsNotInSheet: NonNullable<AuditRun["vendorsNotInSheet"]> = [];
  if (dateRange) {
    const notIn = { $nin: sheetVendorIds.map((v) => new ObjectId(v)), $ne: null };
    const range = { $gte: dateRange.from, $lte: dateRange.to };
    const group = (amount: string) => ({
      $group: { _id: "$vendorId", bills: { $sum: 1 }, total: { $sum: { $ifNull: [amount, 0] } } },
    });
    type G = { _id: ObjectId; bills: number; total: number };
    const totals = new Map<string, G>();
    for (const g of [
      ...(await documents
        .aggregate<G>([
          { $match: { vendorId: notIn, docType: { $ne: "statement" }, invoiceDate: range } },
          group("$total"),
        ])
        .toArray()),
      ...(await db
        .collection("statementLines")
        .aggregate<G>([
          { $match: { vendorId: notIn, type: "invoice", date: range } },
          group("$amount"),
        ])
        .toArray()),
    ]) {
      const cur = totals.get(g._id.toHexString());
      totals.set(g._id.toHexString(), {
        _id: g._id,
        bills: (cur?.bills ?? 0) + g.bills,
        total: (cur?.total ?? 0) + g.total,
      });
    }
    for (const g of totals.values()) {
      vendorsNotInSheet.push({
        vendorId: g._id,
        name: byId.get(g._id.toHexString())?.name ?? "(unknown)",
        bills: g.bills,
        total: g.total,
      });
    }
    vendorsNotInSheet.sort((a, b) => a.name.localeCompare(b.name));
  }

  await runs.updateOne(
    { _id: id },
    {
      $set: {
        status: "done",
        counts,
        dateRange,
        vendorsNotInSheet,
        finishedAt: new Date(),
        durationMs: Date.now() - started,
      },
      $unset: { error: "" },
    },
  );
}

export function createAuditRunner(db: Db, cfg: Config, log: Logger) {
  const runs = db.collection<AuditRun>("auditRuns");
  let chain: Promise<void> = Promise.resolve();
  function enqueue(id: ObjectId) {
    chain = chain.then(() =>
      runAudit(db, cfg, id).catch(async (err: Error) => {
        log.error({ err, auditRunId: id }, "audit failed");
        await runs.updateOne(
          { _id: id },
          { $set: { status: "failed", error: err.message, finishedAt: new Date() } },
        );
      }),
    );
    return chain;
  }
  /** Runs interrupted by a restart start again from the stored Excel file. */
  async function resumeAll() {
    for (const { _id } of await runs
      .find({ status: "running" }, { projection: { _id: 1 } })
      .toArray())
      void enqueue(_id);
  }
  return { enqueue, resumeAll, idle: () => chain };
}
export type AuditRunner = ReturnType<typeof createAuditRunner>;

/** Reads one multipart upload (file + text fields) to a temp file. */
function readUpload(req: Request, tmpDir: string, maxBytes: number) {
  return new Promise<{
    file: (Received & { name: string; truncated: boolean }) | null;
    fields: Record<string, string>;
  }>((resolve, reject) => {
    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: maxBytes, fields: 10, fieldSize: 256 * 1024 },
      });
    } catch {
      return reject(new HttpError(400, "validation", "Expected multipart/form-data"));
    }
    const fields: Record<string, string> = {};
    let pending: Promise<(Received & { name: string; truncated: boolean }) | null> =
      Promise.resolve(null);
    bb.on("field", (name, value) => (fields[name] = value));
    bb.on("file", (_f, stream: Readable & { truncated?: boolean }, info) => {
      pending = receive(stream, tmpDir).then((r) => ({
        ...r,
        name: (info.filename || "sheet.xlsx").slice(0, 255),
        truncated: !!stream.truncated,
      }));
      pending.catch(() => undefined);
    });
    bb.on("error", () => reject(new HttpError(400, "validation", "Malformed multipart body")));
    bb.on("close", () => pending.then((file) => resolve({ file, fields }), reject));
    req.on("close", () => {
      if (!req.complete) bb.destroy(new Error("Upload aborted"));
    });
    req.pipe(bb);
  });
}

/** Checks the upload really is an .xlsx (by content, never the name) and loads it within limits. */
async function openXlsx(file: Received & { truncated: boolean }, cfg: Config) {
  if (file.truncated)
    throw new HttpError(400, "validation", `The file exceeds ${cfg.AUDIT_MAX_UPLOAD_MB} MB`);
  if (file.head.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
    throw new HttpError(
      400,
      "validation",
      "This is an old .xls file. Open it in Excel and save it as .xlsx",
    );
  }
  const notXlsx = new HttpError(400, "validation", "Not an .xlsx workbook");
  if (!isZip(file)) throw notXlsx;
  let entries: Awaited<ReturnType<typeof readEntries>>;
  try {
    const zf = await openZip(file.tmp);
    try {
      entries = await readEntries(zf);
    } finally {
      zf.close();
    }
  } catch {
    throw notXlsx;
  }
  const expanded = entries.reduce((s, e) => s + e.uncompressedSize, 0);
  if (!entries.some((e) => e.fileName === "xl/workbook.xml")) throw notXlsx;
  if (entries.length > 10_000 || expanded > cfg.auditMaxExpandedBytes) {
    throw new HttpError(
      400,
      "validation",
      `The workbook expands to more than ${cfg.AUDIT_MAX_EXPANDED_MB} MB`,
    );
  }
  try {
    return await loadWorkbook(await readFile(file.tmp));
  } catch {
    throw new HttpError(400, "validation", "The workbook could not be read");
  }
}

function sheetOf(wb: ExcelJS.Workbook, name: string | undefined, cfg: Config) {
  const ws = name ? wb.getWorksheet(name) : wb.worksheets[0];
  if (!ws) {
    throw new HttpError(
      400,
      "validation",
      `No sheet named "${name}". Sheets: ${wb.worksheets.map((w) => w.name).join(", ")}`,
    );
  }
  let sheet;
  try {
    sheet = readSheet(ws, isKnownHeader, cfg.AUDIT_MAX_ROWS);
  } catch (err) {
    throw new HttpError(400, "validation", (err as Error).message);
  }
  if (!sheet) {
    throw new HttpError(
      400,
      "validation",
      `No header row found in "${ws.name}": none of the first 20 rows has three known column names (such as Invoice Date, CSIN, Amount)`,
    );
  }
  return { ws, sheet };
}

const jsonCell = (c: Cell) => (c instanceof Date ? c.toISOString().slice(0, 10) : c);

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, "must be an id");
const inlineMapping = z.object({
  name: z.string().trim().max(100).optional(),
  columns: columnsSchema,
  fixedVendorId: objectId.nullable().optional(),
});
const STATUS_FILTER = [...STATUSES, "extra_on_file"] as const;
const rowsQuery = z.object({
  status: z.preprocess((v) => (v === "" ? undefined : v), z.enum(STATUS_FILTER).optional()),
  issue: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.enum([...STATUSES.slice(0, -1), "doc_needs_review"]).optional(),
  ),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export function auditsRouter(db: Db, cfg: Config, runner: AuditRunner) {
  const runs = db.collection<AuditRun>("auditRuns");
  const rowsCol = db.collection<AuditRow>("auditRows");
  const tmpDir = path.join(cfg.STORE_DIR, "tmp");
  const router = Router();

  const loadRun = async (raw: string | undefined) => {
    if (!/^[a-f0-9]{24}$/i.test(raw ?? ""))
      throw new HttpError(400, "validation", "Invalid audit id");
    const run = await runs.findOne({ _id: new ObjectId(raw) });
    if (!run) throw new HttpError(404, "not_found", "Audit not found");
    return run;
  };

  async function withUpload<T>(
    req: Request,
    fn: (
      wb: ExcelJS.Workbook,
      fields: Record<string, string>,
      file: Received & { name: string },
    ) => Promise<T>,
  ) {
    const { file, fields } = await readUpload(req, tmpDir, cfg.auditMaxBytes);
    if (!file) throw new HttpError(400, "validation", "Attach an .xlsx file");
    try {
      return await fn(await openXlsx(file, cfg), fields, file);
    } finally {
      await rm(file.tmp, { force: true });
    }
  }

  /** Sheets, headers, proposed and saved mapping, and a sample, for the mapping screen. Stores nothing. */
  router.post("/preview", async (req, res) => {
    const body = await withUpload(req, async (wb, fields) => {
      const { ws, sheet } = sheetOf(wb, fields.sheet || undefined, cfg);
      const fp = fingerprint(sheet.headers);
      const saved = await savedMappingFor(db, fp);
      return {
        sheets: wb.worksheets.map((w) => ({ name: w.name, rows: w.actualRowCount })),
        sheet: ws.name,
        headerRow: sheet.headerRow,
        headers: sheet.headers.map(({ key, label }) => ({ key, label })),
        fields: FIELDS.map((f) => ({
          field: f,
          label: FIELD_LABELS[f],
          required: REQUIRED.includes(f),
        })),
        proposed: saved?.columns ?? proposeMapping(sheet.headers),
        fingerprint: fp,
        savedMapping: saved,
        rowCount: sheet.rows.length,
        sample: sheet.rows.slice(0, 10).map((r) => ({
          rowNo: r.rowNo,
          cells: Object.fromEntries(Object.entries(r.cells).map(([k, v]) => [k, jsonCell(v)])),
        })),
      };
    });
    res.json(body);
  });

  /** Stores the Excel by hash, records the run and starts it in the background. */
  router.post("/", async (req, res) => {
    const id = await withUpload(req, async (wb, fields, file) => {
      const { ws, sheet } = sheetOf(wb, fields.sheet || undefined, cfg);
      let mapping: AuditRun["mapping"];
      if (fields.mappingId) {
        const m = /^[a-f0-9]{24}$/i.test(fields.mappingId)
          ? await db
              .collection<MappingRecord>("columnMappings")
              .findOne({ _id: new ObjectId(fields.mappingId) })
          : null;
        if (!m) throw new HttpError(400, "validation", "mappingId: no such mapping");
        mapping = {
          mappingId: m._id!,
          name: m.name,
          columns: m.columns,
          fixedVendorId: m.fixedVendorId,
          fixedVendorName: null,
        };
      } else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(fields.mapping ?? "");
        } catch {
          throw new HttpError(400, "validation", "Send mappingId, or mapping as JSON");
        }
        const m = validated(inlineMapping, parsed);
        mapping = {
          mappingId: null,
          name: m.name || null,
          columns: m.columns,
          fixedVendorId: m.fixedVendorId ? new ObjectId(m.fixedVendorId) : null,
          fixedVendorName: null,
        };
      }
      const problems = mappingProblems(
        mapping.columns,
        mapping.fixedVendorId?.toHexString() ?? null,
        sheet.headers,
      );
      if (problems.length) throw new HttpError(400, "validation", problems.join("; "));
      if (mapping.fixedVendorId) {
        const v = await db
          .collection<VendorRecord>("vendors")
          .findOne({ _id: mapping.fixedVendorId });
        if (!v) throw new HttpError(400, "validation", "fixedVendorId: no such vendor");
        mapping.fixedVendorName = v.name;
      }

      // Stored by content hash, like the PDFs; the same workbook uploaded twice is kept once.
      const filePath = `${file.sha256.slice(0, 2)}/${file.sha256}.xlsx`;
      const abs = path.join(cfg.STORE_DIR, filePath);
      await mkdir(path.dirname(abs), { recursive: true });
      if (
        !(await access(abs).then(
          () => true,
          () => false,
        ))
      )
        await rename(file.tmp, abs);

      const _id = new ObjectId();
      await runs.insertOne({
        _id,
        createdAt: new Date(),
        status: "running",
        file: { sha256: file.sha256, filePath, originalName: file.name, sizeBytes: file.sizeBytes },
        sheetName: ws.name,
        headers: sheet.headers,
        mapping,
        fingerprint: fingerprint(sheet.headers),
        tolerances: cfg.tolerances,
        progress: { done: 0, total: sheet.rows.length },
        counts: {},
        skipped: [],
        dateRange: null,
      });
      return _id;
    });
    void runner.enqueue(id);
    res.status(202).json({ id });
  });

  router.get("/", async (_req, res) => {
    const items = await runs
      .find({}, { projection: { headers: 0, skipped: 0 } })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    res.json({ items });
  });

  router.get("/:id", async (req, res) => {
    res.json(await loadRun(req.params.id));
  });

  router.get("/:id/rows", async (req, res) => {
    const run = await loadRun(req.params.id);
    const p = validated(rowsQuery, req.query);
    const filter: Record<string, unknown> = { auditRunId: run._id };
    if (p.status) filter.status = p.status;
    else filter.rowNo = { $ne: null }; // extras have their own tab
    if (p.issue) filter["issues.code"] = p.issue;
    if (p.q) filter.invoiceNoKey = new RegExp(escapeRegex(invoiceKey(p.q)));
    const sort = p.status === "extra_on_file" ? { "pdf.invoiceDate": 1, _id: 1 } : { rowNo: 1 };
    const [items, total] = await Promise.all([
      rowsCol
        .find(filter)
        .sort(sort as never)
        .skip((p.page - 1) * p.pageSize)
        .limit(p.pageSize)
        .toArray(),
      rowsCol.countDocuments(filter),
    ]);
    res.json({
      items,
      total,
      page: p.page,
      pageSize: p.pageSize,
      pages: Math.ceil(total / p.pageSize),
    });
  });

  router.get("/:id/report", async (req, res) => {
    const run = await loadRun(req.params.id);
    if (run.status !== "done")
      throw new HttpError(409, "not_ready", "The audit has not finished yet");
    const base = run.file.originalName
      .replace(/\.xlsx$/i, "")
      .replace(/[^\w.-]+/g, "_")
      .slice(0, 60);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="audit-${base}-${run.createdAt.toISOString().slice(0, 10)}.xlsx"`,
    );
    await writeReport(db, run, res);
  });

  return router;
}
