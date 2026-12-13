import { rm } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import busboy from "busboy";
import { Router } from "express";
import { ObjectId, type Db } from "mongodb";
import { z } from "zod";
import type { Config } from "./config.js";
import type { DocumentRecord, ParseStatus } from "./db.js";
import { HttpError } from "./errors.js";
import type { Ingest } from "./ingest.js";
import { buildFilter, filterSchema, searchRouter, validated } from "./search.js";
import { isPdf, isZip, parseAndSave, receive, storePdf, type Received } from "./store.js";

export type UploadResult =
  | { name: string; status: "stored"; id: string; parseStatus: ParseStatus; parseErrors: string[] }
  | { name: string; status: "duplicate"; id: string }
  | { name: string; status: "job"; jobId: string }
  | { name: string; status: "rejected"; error: string };

const idParam = (raw: string | undefined) => {
  if (!/^[a-f0-9]{24}$/i.test(raw ?? ""))
    throw new HttpError(400, "validation", "Invalid document id");
  return new ObjectId(raw);
};

export function documentsRouter(db: Db, cfg: Config, ingest: Ingest) {
  const docs = db.collection<DocumentRecord>("documents");
  const tmpDir = path.join(cfg.STORE_DIR, "tmp");
  const router = Router();

  /** A PDF is stored and parsed now; a ZIP becomes a background ingest job. */
  async function handleFile(
    stream: Readable & { truncated?: boolean },
    filename: string | undefined,
  ): Promise<UploadResult> {
    // The client's filename is only stored as data, never used to build a path.
    const name = (filename || "unnamed.pdf").slice(0, 255);
    const rejected = (error: string): UploadResult => ({ name, status: "rejected", error });
    let r: Received | undefined;
    try {
      r = await receive(stream, tmpDir);
      if (isZip(r)) {
        if (stream.truncated) return rejected(`ZIP exceeds ${cfg.MAX_ZIP_UPLOAD_MB} MB`);
        try {
          return {
            name,
            status: "job",
            jobId: (await ingest.createZipJob(r.tmp, name)).toHexString(),
          };
        } catch (err) {
          if (err instanceof HttpError) return rejected(err.message);
          throw err;
        }
      }
      if (!isPdf(r)) return rejected("Not a PDF or ZIP file");
      if (stream.truncated || r.sizeBytes > cfg.maxUploadBytes)
        return rejected(`File exceeds ${cfg.MAX_UPLOAD_MB} MB`);
      const { status, doc } = await storePdf(db, cfg, r, name);
      const id = doc._id.toHexString();
      if (status === "duplicate") return { name, status, id };
      return { name, status, id, ...(await parseAndSave(db, cfg, doc._id)) };
    } finally {
      if (r) await rm(r.tmp, { force: true });
    }
  }

  router.post("/upload", async (req, res, next) => {
    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: req.headers,
        limits: {
          // Per-type limits are checked after sniffing the content; this is the outer bound.
          fileSize: Math.max(cfg.maxUploadBytes, cfg.maxZipBytes),
          files: cfg.MAX_FILES_PER_UPLOAD,
          fields: 20,
          parts: cfg.MAX_FILES_PER_UPLOAD + 20,
        },
      });
    } catch {
      throw new HttpError(400, "validation", "Expected multipart/form-data");
    }

    const jobs: Promise<UploadResult>[] = [];
    let tooManyFiles = false;
    let finished = false;
    const fail = (err: unknown) => {
      if (finished) return;
      finished = true;
      req.unpipe(bb);
      next(err);
    };

    bb.on("file", (_field, stream, info) => {
      const job = handleFile(stream, info.filename);
      job.catch(() => undefined); // handled via Promise.all below
      jobs.push(job);
    });
    bb.on("filesLimit", () => (tooManyFiles = true));
    bb.on("error", () => fail(new HttpError(400, "validation", "Malformed multipart body")));
    bb.on("close", () => {
      Promise.all(jobs)
        .then((results) => {
          if (finished) return;
          if (tooManyFiles) {
            throw new HttpError(
              400,
              "validation",
              `At most ${cfg.MAX_FILES_PER_UPLOAD} files per request`,
            );
          }
          if (!results.length) throw new HttpError(400, "validation", "No files in request");
          finished = true;
          res.json({ results });
        })
        .catch(fail);
    });
    // Client went away mid-upload: tear down busboy so in-flight file streams fail and temp files are removed.
    req.on("close", () => {
      if (!req.complete) bb.destroy(new Error("Upload aborted"));
    });
    req.pipe(bb);
  });

  /** Re-parses matching documents (default: pending and needs_review) as a background job. */
  router.post("/reparse", async (req, res) => {
    const { filter } = validated(z.object({ filter: filterSchema.optional() }), req.body ?? {});
    const f = { parseStatus: ["pending", "needs_review"] as ParseStatus[], ...filter };
    const job = await ingest.createReparseJob(buildFilter(f), "reparse");
    res.status(job ? 202 : 200).json({ jobId: job?.id ?? null, total: job?.total ?? 0 });
  });

  router.use(searchRouter(db, cfg));

  router.get("/:id", async (req, res) => {
    const doc = await docs.findOne({ _id: idParam(req.params.id) });
    if (!doc) throw new HttpError(404, "not_found", "Document not found");
    const { rawText, ...rest } = doc;
    // The first lines of the text help identify an unknown layout; the full text stays on the server.
    const textPreview = (rawText ?? "")
      .split(/\n|\f/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 15);
    res.json({ ...rest, textPreview });
  });

  router.get("/:id/file", async (req, res) => {
    const doc = await docs.findOne({ _id: idParam(req.params.id) });
    if (!doc) throw new HttpError(404, "not_found", "Document not found");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="document.pdf"; filename*=UTF-8''${encodeURIComponent(doc.originalName)}`,
    );
    res.sendFile(path.join(cfg.STORE_DIR, doc.filePath));
  });

  return router;
}
