import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Repo root: this file lives in api/src (dev) or api/dist (build). Relative paths in .env resolve from here. */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  MONGO_URI: z.string().min(1).optional(),
  MONGO_HOST: z.string().min(1).default("127.0.0.1"),
  MONGO_PORT: z.coerce.number().int().min(1).max(65535).default(27017),
  MONGO_APP_USER: z.string().min(1).optional(),
  MONGO_APP_PASSWORD: z.string().min(1).optional(),
  MONGO_DB: z.string().min(1).default("bills"),
  STORE_DIR: z.string().min(1),
  BACKUP_DIR: z.string().min(1).default("./backups"),
  BACKUP_KEEP: z.coerce.number().int().positive().default(30),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(25),
  MAX_FILES_PER_UPLOAD: z.coerce.number().int().positive().default(100),
  MAX_ZIP_UPLOAD_MB: z.coerce.number().positive().default(500),
  ZIP_MAX_FILES: z.coerce.number().int().positive().default(5000),
  ZIP_MAX_EXPANDED_MB: z.coerce.number().positive().default(2048),
  INGEST_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  DOWNLOAD_MAX_FILES: z.coerce.number().int().positive().default(1000),
  AUDIT_MAX_UPLOAD_MB: z.coerce.number().positive().default(20),
  AUDIT_MAX_EXPANDED_MB: z.coerce.number().positive().default(200),
  AUDIT_MAX_ROWS: z.coerce.number().int().positive().default(100000),
  AUDIT_AMOUNT_TOLERANCE: z.coerce.number().min(0).default(0.05), // rupees
  AUDIT_TDS_TOLERANCE: z.coerce.number().min(0).default(1), // rupees
  AUDIT_DATE_TOLERANCE_DAYS: z.coerce.number().int().min(0).default(0),
  ADMIN_USERNAME: z.string().trim().min(1).max(64).optional(),
  ADMIN_PASSWORD: z.string().min(12).max(256).optional(),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
  COOKIE_SECURE: z.enum(["true", "false"]).optional(),
  LOGIN_MAX_FAILURES: z.coerce.number().int().positive().default(5),
  LOGIN_LOCKOUT_MINUTES: z.coerce.number().positive().default(15),
  // Browser origins allowed to call the API (the site's own address included), comma-separated.
  ALLOWED_ORIGINS: z.string().optional(),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  // Treat empty strings (e.g. "ADMIN_PASSWORD=") as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment:\n  ${issues.join("\n  ")}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === "production" && !c.ALLOWED_ORIGINS) {
    throw new Error(
      "Invalid environment: set ALLOWED_ORIGINS (e.g. https://bills.example.com) in production",
    );
  }
  let mongoUri = c.MONGO_URI;
  if (!mongoUri) {
    if (!c.MONGO_APP_USER || !c.MONGO_APP_PASSWORD) {
      throw new Error(
        "Invalid environment: set MONGO_APP_USER and MONGO_APP_PASSWORD (or MONGO_URI)",
      );
    }
    const auth = `${encodeURIComponent(c.MONGO_APP_USER)}:${encodeURIComponent(c.MONGO_APP_PASSWORD)}`;
    mongoUri = `mongodb://${auth}@${c.MONGO_HOST}:${c.MONGO_PORT}/${c.MONGO_DB}?authSource=${c.MONGO_DB}`;
  }
  return {
    ...c,
    MONGO_URI: mongoUri,
    STORE_DIR: path.resolve(repoRoot, c.STORE_DIR),
    BACKUP_DIR: path.resolve(repoRoot, c.BACKUP_DIR),
    maxUploadBytes: Math.floor(c.MAX_UPLOAD_MB * 1024 * 1024),
    maxZipBytes: Math.floor(c.MAX_ZIP_UPLOAD_MB * 1024 * 1024),
    zipMaxExpandedBytes: Math.floor(c.ZIP_MAX_EXPANDED_MB * 1024 * 1024),
    auditMaxBytes: Math.floor(c.AUDIT_MAX_UPLOAD_MB * 1024 * 1024),
    auditMaxExpandedBytes: Math.floor(c.AUDIT_MAX_EXPANDED_MB * 1024 * 1024),
    tolerances: {
      amountPaise: Math.round(c.AUDIT_AMOUNT_TOLERANCE * 100),
      tdsPaise: Math.round(c.AUDIT_TDS_TOLERANCE * 100),
      dateDays: c.AUDIT_DATE_TOLERANCE_DAYS,
    },
    allowedOrigins: (c.ALLOWED_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000")
      .split(",")
      .map((o) => o.trim().replace(/\/$/, ""))
      .filter(Boolean),
    cookieSecure: c.COOKIE_SECURE ? c.COOKIE_SECURE === "true" : c.NODE_ENV === "production",
  };
}
