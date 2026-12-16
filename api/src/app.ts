import express, { type RequestHandler } from "express";
import helmet from "helmet";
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

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CORS for ALLOWED_ORIGINS, and the cross-site request forgery check: a state-changing request must not
 * come from another site (its Origin, when the browser sends one, must be allowed). Backs up SameSite.
 */
export function originGuard(allowed: string[]): RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    const ok = origin !== undefined && allowed.includes(origin);
    if (ok) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.vary("Origin");
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        return void res.status(204).end();
      }
    }
    if (SAFE_METHODS.has(req.method)) return next();
    const crossSite = origin === undefined && req.headers["sec-fetch-site"] === "cross-site";
    if ((origin !== undefined && !ok) || crossSite)
      return sendError(res, 403, "forbidden_origin", "Request from another site refused");
    next();
  };
}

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
      // Never log credentials, session ids or bill details: no headers, no bodies, and no query string
      // (searches carry bill numbers).
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url.split("?")[0],
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(
    helmet({
      // JSON and PDFs only: nothing here may load scripts, styles or be framed by another site.
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { "default-src": ["'none'"], "frame-ancestors": ["'self'"] },
      },
      strictTransportSecurity: cfg.cookieSecure,
    }),
  );
  app.use(originGuard(cfg.allowedOrigins));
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
