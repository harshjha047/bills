import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Express } from "express";
import { MongoMemoryServer } from "mongodb-memory-server";
import type { Db, MongoClient } from "mongodb";
import { pino } from "pino";
import request from "supertest";
import yauzl from "yauzl";
import yazl from "yazl";
import { createApp } from "../src/app.js";
import { ensureAdmin } from "../src/auth.js";
import { loadConfig, type Config } from "../src/config.js";
import { connectWithRetry, setupCollections } from "../src/db.js";
import { createAuditRunner, type AuditRunner } from "../src/audit.js";
import { createIngest, type Ingest } from "../src/ingest.js";
import { seedVendors } from "../src/vendors.js";

export const FIXTURES = path.join(import.meta.dirname, "fixtures");
/** The sample Airtel bills are not committed; tests that need them are skipped when absent. */
export const hasFixtures =
  existsSync(FIXTURES) && readdirSync(FIXTURES).some((f) => f.endsWith(".pdf"));
export const fixture = (billNo: string) => {
  const name = readdirSync(FIXTURES).find((f) => f.includes(billNo));
  if (!name) throw new Error(`fixture ${billNo} missing in ${FIXTURES}`);
  return { name, data: readFileSync(path.join(FIXTURES, name)) };
};

/** A sample from a vendor's fixture folder (pioneer, ctrls, extreme), by part of its file name. */
export const sample = (folder: string, part: string) => {
  const dir = path.join(FIXTURES, folder);
  const name = existsSync(dir) ? readdirSync(dir).find((f) => f.includes(part)) : undefined;
  if (!name) throw new Error(`sample ${folder}/${part} missing`);
  return { name, data: readFileSync(path.join(dir, name)) };
};
export const hasSamples = ["pioneer", "ctrls", "extreme"].every((d) =>
  existsSync(path.join(FIXTURES, d)),
);

/** A minimal valid one-page PDF. With text it has a text layer; with null the page is blank. */
export function makePdf(text: string | null) {
  const content = text ? `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET` : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

export function makeZip(entries: [string, Buffer][]) {
  const zip = new yazl.ZipFile();
  for (const [name, data] of entries) zip.addBuffer(data, name);
  zip.end();
  const chunks: Buffer[] = [];
  return new Promise<Buffer>((resolve, reject) => {
    zip.outputStream.on("data", (c: Buffer) => chunks.push(c));
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on("error", reject);
  });
}

/** Entry name -> content of a ZIP held in memory. */
export function readZip(buf: Buffer) {
  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zf) => {
      if (err) return reject(err);
      const out = new Map<string, Buffer>();
      zf.on("entry", (e: yauzl.Entry) =>
        zf.openReadStream(e, (err2, s) => {
          if (err2) return reject(err2);
          const parts: Buffer[] = [];
          s.on("data", (c: Buffer) => parts.push(c));
          s.on("end", () => {
            out.set(e.fileName, Buffer.concat(parts));
            zf.readEntry();
          });
        }),
      );
      zf.on("end", () => resolve(out));
      zf.readEntry();
    });
  });
}

/** supertest parser that keeps binary bodies (ZIPs) as a Buffer. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- supertest types the raw response loosely
export const binary = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
  const parts: Buffer[] = [];
  res.on("data", (c: Buffer) => parts.push(c));
  res.on("end", () => cb(null, Buffer.concat(parts)));
};

export interface TestApp {
  app: Express;
  db: Db;
  cfg: Config;
  ingest: Ingest;
  audits: AuditRunner;
  cookie: string[];
  close: () => Promise<void>;
}

export async function startTestApp(env: Record<string, string> = {}): Promise<TestApp> {
  const mongod = await MongoMemoryServer.create();
  const storeDir = mkdtempSync(path.join(tmpdir(), "bills-p2-"));
  const cfg = loadConfig({
    NODE_ENV: "test",
    MONGO_URI: mongod.getUri(),
    MONGO_DB: "bills_test",
    STORE_DIR: storeDir,
    ADMIN_USERNAME: "accounts",
    ADMIN_PASSWORD: "correct-horse-battery",
    ...env,
  });
  const log = pino({ level: "silent" });
  const { client, db } = await connectWithRetry(cfg.MONGO_URI, cfg.MONGO_DB, log, 1);
  await setupCollections(db);
  await ensureAdmin(db, cfg, log);
  await seedVendors(db);
  const ingest = createIngest(db, cfg, log);
  const audits = createAuditRunner(db, cfg, log);
  const app = createApp(db, cfg, log, ingest, audits);
  const login = await request(app)
    .post("/api/auth/login")
    .send({ username: "accounts", password: "correct-horse-battery" });
  return {
    app,
    db,
    cfg,
    ingest,
    audits,
    cookie: login.headers["set-cookie"] as unknown as string[],
    close: async () => {
      await ingest.idle();
      await audits.idle();
      await (client as MongoClient).close();
      await mongod.stop();
      rmSync(storeDir, { recursive: true, force: true });
    },
  };
}
