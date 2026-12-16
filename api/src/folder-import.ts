import { createReadStream } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Db, ObjectId } from "mongodb";
import type yauzl from "yauzl";
import type { Config } from "./config.js";
import type { DocumentRecord, ParseStatus } from "./db.js";
import { openZip, pool, readEntries } from "./ingest.js";
import { isPdf, parseAndSave, receive, storePdf, type Received } from "./store.js";

/** What happened to one file (or one ZIP entry, named "archive.zip!entry.pdf"). */
export interface ImportItem {
  path: string;
  outcome: "stored" | "duplicate" | "ignored" | "rejected";
  documentId?: ObjectId;
  reasons?: string[];
}

export interface ImportSummary {
  root: string;
  startedAt: string;
  finishedAt: string;
  seconds: number;
  peakRssMb: number;
  seen: number;
  counts: Record<ImportItem["outcome"], number>;
  /** Unique documents this batch touched, by parse status and by vendor. */
  documents: number;
  byStatus: Record<string, number>;
  byVendor: Record<string, Record<string, number>>;
  notOk: { path: string; vendor: string; parseStatus: ParseStatus; reasons: string[] }[];
  ignored: string[];
  rejected: { path: string; reasons: string[] }[];
}

export interface ImportOptions {
  concurrency: number;
  progressEvery: number;
  onProgress?: (line: string) => void;
}

/** Every file under root, sorted, as paths relative to root with "/" separators. */
export async function walk(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();
}

const ext = (name: string) => path.extname(name).toLowerCase();
/** A ZIP inside a ZIP is opened; one nested deeper is listed as ignored. */
const MAX_ZIP_DEPTH = 2;

const openEntry = (zf: yauzl.ZipFile, e: yauzl.Entry) =>
  new Promise<Readable>((resolve, reject) =>
    zf.openReadStream(e, (err, s) => (err ? reject(err) : resolve(s))),
  );

/**
 * Imports every PDF under root (and every PDF inside ZIPs there) through the web upload's pipeline:
 * stream to a temp file while hashing, store by SHA-256, parse. Rerunnable: files already stored are
 * duplicates, and a stored file whose parse was interrupted ("pending") is parsed now.
 */
export async function importFolder(db: Db, cfg: Config, root: string, opts: ImportOptions) {
  const started = Date.now();
  const tmpDir = path.join(cfg.STORE_DIR, "tmp");
  const items: ImportItem[] = [];
  const counts = { stored: 0, duplicate: 0, ignored: 0, rejected: 0 };
  let peakRss = process.memoryUsage().rss;
  const files = await walk(root);

  const add = (item: ImportItem) => {
    items.push(item);
    counts[item.outcome]++;
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    if (opts.onProgress && items.length % opts.progressEvery === 0) {
      const c = counts;
      opts.onProgress(
        `${items.length} files: ${c.stored} stored, ${c.duplicate} duplicate, ${c.ignored} ignored, ` +
          `${c.rejected} rejected; ${Math.round((Date.now() - started) / 1000)} s, ` +
          `rss ${Math.round(peakRss / 1048576)} MB`,
      );
    }
  };

  /** Stores and parses one received file. The caller removes r.tmp. */
  async function importReceived(name: string, r: Received): Promise<ImportItem> {
    if (!isPdf(r)) return { path: name, outcome: "rejected", reasons: ["Not a PDF file"] };
    // Stored under its own file name, as a web upload is; the ZIP path stays in the report.
    const fileName = path.posix.basename(name.split("!").at(-1)!).slice(0, 255);
    const { status, doc } = await storePdf(db, cfg, r, fileName);
    if (status === "stored" || doc.parseStatus === "pending") await parseAndSave(db, cfg, doc._id);
    return { path: name, outcome: status, documentId: doc._id };
  }

  async function importStream(name: string, open: () => Promise<Readable>, size: number) {
    if (size > cfg.maxUploadBytes) {
      return add({
        path: name,
        outcome: "rejected",
        reasons: [`File exceeds ${cfg.MAX_UPLOAD_MB} MB`],
      });
    }
    let r: Received | undefined;
    try {
      r = await receive(await open(), tmpDir);
      add(await importReceived(name, r));
    } catch (err) {
      add({
        path: name,
        outcome: "rejected",
        reasons: [`Could not read: ${(err as Error).message}`],
      });
    } finally {
      if (r) await rm(r.tmp, { force: true });
    }
  }

  /** Imports a ZIP's PDFs, and those of ZIPs inside it up to MAX_ZIP_DEPTH, each within the upload limits. */
  async function importZip(abs: string, label: string, depth = 1): Promise<void> {
    let zf: yauzl.ZipFile;
    let entries: yauzl.Entry[];
    try {
      zf = await openZip(abs);
      entries = await readEntries(zf);
    } catch (err) {
      return add({
        path: label,
        outcome: "rejected",
        reasons: [`ZIP unreadable: ${(err as Error).message}`],
      });
    }
    try {
      const expanded = entries.reduce((s, e) => s + e.uncompressedSize, 0);
      // Same limits as a ZIP upload, so a bomb in the folder cannot fill the disk.
      if (entries.length > cfg.ZIP_MAX_FILES || expanded > cfg.zipMaxExpandedBytes) {
        return add({
          path: label,
          outcome: "rejected",
          reasons: [
            `ZIP over the limits (${entries.length} files, ${Math.round(expanded / 1048576)} MB expanded)`,
          ],
        });
      }
      const nested: yauzl.Entry[] = [];
      await pool(entries, opts.concurrency, async (e) => {
        const name = `${label}!${e.fileName}`;
        if (ext(e.fileName) === ".zip" && depth < MAX_ZIP_DEPTH) return void nested.push(e);
        if (ext(e.fileName) !== ".pdf") return add({ path: name, outcome: "ignored" });
        await importStream(name, () => openEntry(zf, e), e.uncompressedSize);
      });
      for (const e of nested) {
        const name = `${label}!${e.fileName}`;
        if (e.uncompressedSize > cfg.maxZipBytes) {
          add({
            path: name,
            outcome: "rejected",
            reasons: [`ZIP exceeds ${cfg.MAX_ZIP_UPLOAD_MB} MB`],
          });
          continue;
        }
        let r: Received | undefined;
        try {
          r = await receive(await openEntry(zf, e), tmpDir);
          await importZip(r.tmp, name, depth + 1);
        } catch (err) {
          add({
            path: name,
            outcome: "rejected",
            reasons: [`Could not read: ${(err as Error).message}`],
          });
        } finally {
          if (r) await rm(r.tmp, { force: true });
        }
      }
    } finally {
      zf.close();
    }
  }

  await pool(
    files.filter((f) => ext(f) !== ".zip"),
    opts.concurrency,
    async (rel) => {
      if (ext(rel) !== ".pdf") return add({ path: rel, outcome: "ignored" });
      const abs = path.join(root, rel);
      await importStream(rel, async () => createReadStream(abs), (await stat(abs)).size);
    },
  );
  for (const rel of files.filter((f) => ext(f) === ".zip"))
    await importZip(path.join(root, rel), rel);

  return summarize(db, root, items, started, peakRss);
}

type DocInfo = Pick<DocumentRecord, "vendor" | "parseStatus" | "parseErrors">;

async function summarize(
  db: Db,
  root: string,
  items: ImportItem[],
  started: number,
  peakRss: number,
): Promise<ImportSummary> {
  const ids = [
    ...new Map(
      items.flatMap((i) => (i.documentId ? [[String(i.documentId), i.documentId]] : [])),
    ).values(),
  ];
  const docs = new Map<string, DocInfo>();
  for (let i = 0; i < ids.length; i += 1000) {
    const batch = await db
      .collection<DocumentRecord>("documents")
      .find(
        { _id: { $in: ids.slice(i, i + 1000) } },
        { projection: { vendor: 1, parseStatus: 1, parseErrors: 1 } },
      )
      .toArray();
    for (const d of batch) docs.set(String(d._id), d);
  }
  const byStatus: Record<string, number> = {};
  const byVendor: Record<string, Record<string, number>> = {};
  const notOk: ImportSummary["notOk"] = [];
  const seenDoc = new Set<string>();
  for (const item of items) {
    const key = String(item.documentId);
    const d = docs.get(key);
    if (!d || seenDoc.has(key)) continue; // a file stored twice in one batch counts once
    seenDoc.add(key);
    const vendor = d.vendor ?? "(unknown)";
    byStatus[d.parseStatus] = (byStatus[d.parseStatus] ?? 0) + 1;
    const v = (byVendor[vendor] ??= {});
    v[d.parseStatus] = (v[d.parseStatus] ?? 0) + 1;
    if (d.parseStatus !== "ok") {
      notOk.push({
        path: item.path,
        vendor,
        parseStatus: d.parseStatus,
        reasons: d.parseErrors ?? [],
      });
    }
  }
  const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
  const of = (o: ImportItem["outcome"]) => items.filter((i) => i.outcome === o);
  return {
    root,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    seconds: Math.round((Date.now() - started) / 100) / 10,
    peakRssMb: Math.round(peakRss / 1048576),
    seen: items.length,
    counts: {
      stored: of("stored").length,
      duplicate: of("duplicate").length,
      ignored: of("ignored").length,
      rejected: of("rejected").length,
    },
    documents: seenDoc.size,
    byStatus,
    byVendor,
    notOk: notOk.sort(byPath),
    ignored: of("ignored")
      .map((i) => i.path)
      .sort(),
    rejected: of("rejected")
      .map((i) => ({ path: i.path, reasons: i.reasons ?? [] }))
      .sort(byPath),
  };
}

const kv = (o: Record<string, number>) =>
  Object.entries(o)
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");

/** Plain-text version of the summary, for the screen and the saved .txt. */
export function formatSummary(s: ImportSummary) {
  const c = s.counts;
  const lines = [
    `Folder: ${s.root}`,
    `Files seen ${s.seen}: stored ${c.stored}, duplicates ${c.duplicate}, ignored ${c.ignored}, rejected ${c.rejected}`,
    `Documents in this batch: ${s.documents} (${kv(s.byStatus)})`,
    `Time ${s.seconds} s (${s.seconds ? Math.round((s.seen / s.seconds) * 60) : 0} files/min), peak memory ${s.peakRssMb} MB`,
    "",
    "Per vendor:",
    ...Object.keys(s.byVendor)
      .sort()
      .map((v) => `  ${v}: ${kv(s.byVendor[v]!)}`),
  ];
  if (s.notOk.length) {
    lines.push("", `Not ok (${s.notOk.length}):`);
    for (const n of s.notOk) lines.push(`  [${n.parseStatus}] ${n.path}: ${n.reasons.join("; ")}`);
  }
  if (s.rejected.length) {
    lines.push("", `Rejected (${s.rejected.length}):`);
    for (const r of s.rejected) lines.push(`  ${r.path}: ${r.reasons.join("; ")}`);
  }
  if (s.ignored.length) {
    lines.push("", `Ignored, not PDF (${s.ignored.length}):`);
    for (const i of s.ignored) lines.push(`  ${i}`);
  }
  return lines.join("\n");
}
