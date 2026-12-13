import express from "express";
import type { Db } from "mongodb";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";
import { authRouter, requireAuth } from "./auth.js";
import type { Config } from "./config.js";
import { documentsRouter } from "./documents.js";
import { errorHandler, sendError } from "./errors.js";
import { auditsRouter, createAuditRunner, type AuditRunner } from "./audit.js";
import { createIngest, ingestJobsRouter, type Ingest } from "./ingest.js";
import { mappingsRouter } from "./mapping.js";
import { reviewRouter } from "./review.js";
import { vendorsRouter } from "./vendors.js";

export function createApp(
  db: Db,
  cfg: Config,
  log: Logger,
  ingest: Ingest = createIngest(db, cfg, log),
  audits: AuditRunner = createAuditRunner(db, cfg, log),
) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback"); // requests arrive via the Next.js server on the same machine

  app.use(
    pinoHttp({
      logger: log,
      // Never log credentials or session ids. Bodies are not logged at all.
      redact: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]'],
    }),
  );
  app.use(express.json({ limit: "1mb" })); // room for a download list of a few thousand ids

  app.get("/api/health", async (_req, res) => {
    try {
      await db.command({ ping: 1 });
      res.json({ status: "ok", api: "up", db: "up" });
    } catch {
      res.status(503).json({ status: "degraded", api: "up", db: "down" });
    }
  });

  app.use("/api/auth", authRouter(db, cfg));
  app.use("/api", requireAuth(db));
  app.use("/api/documents", documentsRouter(db, cfg, ingest));
  app.use("/api/ingest-jobs", ingestJobsRouter(db));
  app.use("/api/vendors", vendorsRouter(db));
  app.use("/api/audits", auditsRouter(db, cfg, audits));
  app.use("/api/mappings", mappingsRouter(db));
  app.use("/api/review", reviewRouter(db, cfg));

  app.use((_req, res) => sendError(res, 404, "not_found", "Route not found"));
  app.use(errorHandler);
  return app;
}
