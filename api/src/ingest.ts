import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { Router } from "express";
import { ObjectId, type Db, type Filter } from "mongodb";
import type { Logger } from "pino";
import yauzl from "yauzl";
import type { Config } from "./config.js";
import type { DocumentRecord, ParseStatus } from "./db.js";
import { HttpError } from "./errors.js";
import { isPdf, parseAndSave, receive, storePdf, type Received } from "./store.js";

export interface JobFile {
  name: string;
  status: "pending" | "stored" | "duplicate" | "rejected" | "reparsed";
  documentId?: ObjectId;
  parseStatus?: ParseStatus;
  reasons?: string[];
}

export interface IngestJob {
  _id: ObjectId;
  kind: "zip" | "reparse";
  source: string;
  status: "running" | "done" | "failed";
  createdAt: Date;
  finishedAt?: Date;
  error?: string;
  zipPath?: string; // relative to STORE_DIR
  total: number;
  counts: Record<Exclude<JobFile["status"], "pending"> | "ok" | "needs_review" | "failed", number>;
  files: JobFile[];
}

const emptyCounts = (): IngestJob["counts"] => ({
  stored: 0,
  duplicate: 0,
  rejected: 0,
  reparsed: 0,
  ok: 0,
  needs_review: 0,
  failed: 0,
});

export const openZip = (file: string) =>
  new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zf) =>
      err ? reject(err) : resolve(zf),
    ),
  );

/** File entries in central-directory order. yauzl rejects absolute paths, "..", and backslashes. */
export const readEntries = (zf: yauzl.ZipFile) =>
  new Promise<yauzl.Entry[]>((resolve, reject) => {
    const out: yauzl.Entry[] = [];
    zf.on("entry", (e: yauzl.Entry) => {
      if (!e.fileName.endsWith("/")) out.push(e);
      zf.readEntry();
    });
    zf.on("end", () => resolve(out));
    zf.on("error", reject);
    zf.readEntry();
  });

const openEntry = (zf: yauzl.ZipFile, e: yauzl.Entry) =>
  new Promise<Readable>((resolve, reject) =>
    zf.openReadStream(e, (err, s) => (err ? reject(err) : resolve(s))),
  );

/** Runs fn over items with at most n in flight. */
export async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

export function createIngest(db: Db, cfg: Config, log: Logger) {
  const jobs = db.collection<IngestJob>("ingestJobs");
  const tmpDir = path.join(cfg.STORE_DIR, "tmp");
  let chain: Promise<void> = Promise.resolve();

  /** Jobs run one at a time; files within a job run INGEST_CONCURRENCY at a time. */
  function enqueue(id: ObjectId) {
    chain = chain.then(() =>
      runJob(id).catch(async (err: Error) => {
        log.error({ err, jobId: id }, "ingest job stopped; it resumes on the next start");
        await jobs.updateOne({ _id: id }, { $set: { error: err.message } }).catch(() => undefined);
      }),
    );
    return chain;
  }

  /** Records one file's result exactly once; counts are updated in the same atomic write. */
  async function record(jobId: ObjectId, i: number, f: JobFile) {
    const inc: Record<string, number> = { [`counts.${f.status}`]: 1 };
    if ((f.status === "stored" || f.status === "reparsed") && f.parseStatus)
      inc[`counts.${f.parseStatus}`] = 1;
    const pending = { _id: jobId, [`files.${i}.status`]: "pending" } as Filter<IngestJob>;
    if (f.status === "stored") {
      // Only one file of the job may claim a document as "stored" (a ZIP can hold the same PDF twice).
      const claimed = await jobs.updateOne(
        {
          ...pending,
          files: { $not: { $elemMatch: { documentId: f.documentId, status: "stored" } } },
        },
        { $set: { [`files.${i}`]: f }, $inc: inc },
      );
      if (claimed.matchedCount) return;
      return record(jobId, i, { ...f, status: "duplicate" });
    }
    await jobs.updateOne(pending, { $set: { [`files.${i}`]: f }, $inc: inc });
  }

  async function processEntry(
    job: IngestJob,
    zf: yauzl.ZipFile,
    entry: yauzl.Entry,
  ): Promise<JobFile> {
    const name = entry.fileName;
    const reject = (reason: string): JobFile => ({ name, status: "rejected", reasons: [reason] });
    if (entry.uncompressedSize > cfg.maxUploadBytes)
      return reject(`File exceeds ${cfg.MAX_UPLOAD_MB} MB`);
    let r: Received | undefined;
    try {
      try {
        r = await receive(await openEntry(zf, entry), tmpDir);
      } catch (err) {
        return reject(`Could not extract from the ZIP: ${(err as Error).message}`);
      }
      if (!isPdf(r)) return reject("Not a PDF file");
      const { status, doc } = await storePdf(
        db,
        cfg,
        r,
        path.posix.basename(name).slice(0, 255),
        job._id,
      );
      // Also "ours" if stored by this job before a crash, but not yet recorded.
      if (status === "stored" || doc.ingestJobId?.equals(job._id)) {
        const { parseStatus, parseErrors } = await parseAndSave(db, cfg, doc._id);
        return { name, status: "stored", documentId: doc._id, parseStatus, reasons: parseErrors };
      }
      return { name, status: "duplicate", documentId: doc._id, parseStatus: doc.parseStatus };
    } finally {
      if (r) await rm(r.tmp, { force: true });
    }
  }

  async function runJob(id: ObjectId) {
    const job = await jobs.findOne({ _id: id });
    if (!job || job.status !== "running") return;
    const pending = job.files.flatMap((f, i) => (f.status === "pending" ? [i] : []));

    if (job.kind === "reparse") {
      await pool(pending, cfg.INGEST_CONCURRENCY, async (i) => {
        const f = job.files[i]!;
        const { parseStatus, parseErrors } = await parseAndSave(db, cfg, f.documentId!);
        await record(id, i, { ...f, status: "reparsed", parseStatus, reasons: parseErrors });
      });
    } else {
      const zipAbs = path.join(cfg.STORE_DIR, job.zipPath!);
      let zf: yauzl.ZipFile;
      let entries: yauzl.Entry[];
      try {
        zf = await openZip(zipAbs);
        entries = await readEntries(zf);
      } catch (err) {
        // Without the ZIP nothing more can be done: say so for every unfinished file.
        for (const i of pending)
          await record(id, i, {
            name: job.files[i]!.name,
            status: "rejected",
            reasons: [
              `The uploaded ZIP is no longer readable (${(err as Error).message}); upload it again`,
            ],
          });
        await jobs.updateOne(
          { _id: id },
          { $set: { status: "failed", finishedAt: new Date(), error: "ZIP unreadable" } },
        );
        return;
      }
      try {
        await pool(pending, cfg.INGEST_CONCURRENCY, async (i) =>
          record(id, i, await processEntry(job, zf, entries[i]!)),
        );
      } finally {
        zf.close();
      }
      await rm(zipAbs, { force: true });
    }
    await jobs.updateOne(
      { _id: id },
      { $set: { status: "done", finishedAt: new Date() }, $unset: { error: "" } },
    );
    log.info({ jobId: id }, "ingest job finished");
  }

  /** Checks the ZIP's central directory, moves it under STORE_DIR/ingest and starts the job. */
  async function createZipJob(tmpZip: string, source: string) {
    let entries: yauzl.Entry[];
    try {
      const zf = await openZip(tmpZip);
      try {
        entries = await readEntries(zf);
      } finally {
        zf.close();
      }
    } catch (err) {
      throw new HttpError(400, "validation", `ZIP rejected: ${(err as Error).message}`);
    }
    const expanded = entries.reduce((s, e) => s + e.uncompressedSize, 0);
    if (!entries.length)
      throw new HttpError(400, "validation", "ZIP rejected: it contains no files");
    if (entries.length > cfg.ZIP_MAX_FILES) {
      throw new HttpError(
        400,
        "validation",
        `ZIP rejected: ${entries.length} files, the limit is ${cfg.ZIP_MAX_FILES}`,
      );
    }
    if (expanded > cfg.zipMaxExpandedBytes) {
      throw new HttpError(
        400,
        "validation",
        `ZIP rejected: expands to ${mb(expanded)} MB, the limit is ${cfg.ZIP_MAX_EXPANDED_MB} MB`,
      );
    }
    const _id = new ObjectId();
    const zipPath = `ingest/${_id.toHexString()}.zip`;
    await mkdir(path.join(cfg.STORE_DIR, "ingest"), { recursive: true });
    await rename(tmpZip, path.join(cfg.STORE_DIR, zipPath));
    await jobs.insertOne({
      _id,
      kind: "zip",
      source,
      status: "running",
      createdAt: new Date(),
      zipPath,
      total: entries.length,
      counts: emptyCounts(),
      files: entries.map((e) => ({ name: e.fileName, status: "pending" })),
    });
    void enqueue(_id);
    return _id;
  }

  async function createReparseJob(filter: Filter<DocumentRecord>, source: string) {
    const docs = await db
      .collection<DocumentRecord>("documents")
      .find(filter, { projection: { originalName: 1 } })
      .toArray();
    if (!docs.length) return null;
    const _id = new ObjectId();
    await jobs.insertOne({
      _id,
      kind: "reparse",
      source,
      status: "running",
      createdAt: new Date(),
      total: docs.length,
      counts: emptyCounts(),
      files: docs.map((d) => ({ name: d.originalName, documentId: d._id!, status: "pending" })),
    });
    void enqueue(_id);
    return { id: _id, total: docs.length };
  }

  /** Picks up jobs that were running when the process stopped. */
  async function resumeAll() {
    for (const { _id } of await jobs
      .find({ status: "running" }, { projection: { _id: 1 } })
      .sort({ createdAt: 1 })
      .toArray()) {
      log.info({ jobId: _id }, "resuming ingest job");
      void enqueue(_id);
    }
  }

  return { createZipJob, createReparseJob, resumeAll, enqueue, idle: () => chain };
}

export type Ingest = ReturnType<typeof createIngest>;

export function ingestJobsRouter(db: Db) {
  const jobs = db.collection<IngestJob>("ingestJobs");
  const router = Router();
  router.get("/", async (_req, res) => {
    const items = await jobs
      .find({}, { projection: { files: 0, zipPath: 0 } })
      .sort({ createdAt: -1 })
      .limit(10)
      .toArray();
    res.json({ items });
  });
  router.get("/:id", async (req, res) => {
    const id = req.params.id ?? "";
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new HttpError(400, "validation", "Invalid job id");
    const job = await jobs.findOne({ _id: new ObjectId(id) }, { projection: { zipPath: 0 } });
    if (!job) throw new HttpError(404, "not_found", "Job not found");
    res.json(job);
  });
  return router;
}
