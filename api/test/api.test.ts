import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Express } from "express";
import { MongoMemoryServer } from "mongodb-memory-server";
import { type Db, type MongoClient, ObjectId } from "mongodb";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { ensureAdmin } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { connectWithRetry, setupCollections } from "../src/db.js";

const USER = "accounts";
const PASS = "correct-horse-battery";
const log = pino({ level: "silent" });

let mongod: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let app: Express;
let storeDir: string;

const pdf = (text: string) => Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function login() {
  const res = await request(app).post("/api/auth/login").send({ username: USER, password: PASS });
  expect(res.status).toBe(200);
  return res.headers["set-cookie"] as unknown as string[];
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  storeDir = mkdtempSync(path.join(tmpdir(), "bills-store-"));
  const cfg = loadConfig({
    NODE_ENV: "test",
    MONGO_URI: mongod.getUri(),
    MONGO_DB: "bills_test",
    STORE_DIR: storeDir,
    ADMIN_USERNAME: USER,
    ADMIN_PASSWORD: PASS,
    LOGIN_MAX_FAILURES: "3",
    MAX_UPLOAD_MB: "0.01", // ~10 KB, so the size limit is cheap to test
  });
  ({ client, db } = await connectWithRetry(cfg.MONGO_URI, cfg.MONGO_DB, log, 1));
  await setupCollections(db);
  await setupCollections(db); // idempotent on restart
  await ensureAdmin(db, cfg, log);
  await ensureAdmin(db, cfg, log); // second start must not create or overwrite
  app = createApp(db, cfg, log);
});

afterAll(async () => {
  await client?.close();
  await mongod?.stop();
  rmSync(storeDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.collection("users").updateMany({}, { $set: { failedLogins: 0, lockedUntil: null } });
});

describe("health", () => {
  it("reports api and db up without auth", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", api: "up", db: "up" });
  });

  it("reports db down with 503", async () => {
    const deadDb = {
      command: () => Promise.reject(new Error("down")),
      collection: db.collection.bind(db),
    };
    const cfg = loadConfig({ MONGO_URI: "unused", STORE_DIR: storeDir });
    const res = await request(createApp(deadDb as unknown as Db, cfg, log)).get("/api/health");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "degraded", api: "up", db: "down" });
  });
});

describe("database setup", () => {
  it("creates all collections and the unique sha256 index", async () => {
    const names = (await db.listCollections().toArray()).map((c) => c.name);
    for (const n of ["vendors", "documents", "auditRuns", "auditRows", "columnMappings"]) {
      expect(names).toContain(n);
    }
    const idx = await db.collection("documents").indexes();
    expect(idx.find((i) => i.key.sha256 === 1)?.unique).toBe(true);
  });

  it("rejects malformed documents records", async () => {
    await expect(db.collection("documents").insertOne({ sha256: "nope" })).rejects.toThrow(
      /validation/i,
    );
  });
});

describe("login and lockout", () => {
  it("creates exactly one user from env, with an argon2id hash", async () => {
    expect(await db.collection("users").countDocuments()).toBe(1);
    const user = await db.collection("users").findOne({ username: USER });
    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it("logs in and sets an httpOnly sameSite session cookie", async () => {
    const cookie = (await login())[0]!;
    expect(cookie).toMatch(/^sid=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // Only a hash of the token is stored, never the token itself.
    const token = cookie.split(";")[0]!.slice(4);
    expect(await db.collection("sessions").findOne({ _id: token as never })).toBeNull();
  });

  it("answers a wrong password and an unknown user the same way", async () => {
    const a = await request(app)
      .post("/api/auth/login")
      .send({ username: USER, password: "wrong-password" });
    const b = await request(app)
      .post("/api/auth/login")
      .send({ username: "nobody", password: "wrong-password" });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body).toEqual(b.body);
    expect(a.body.error.code).toBe("invalid_credentials");
  });

  it("validates the body", async () => {
    const res = await request(app).post("/api/auth/login").send({ username: USER });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation");
    const bad = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send("{oops");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("bad_request");
  });

  it("locks the account after repeated failures, even for the right password", async () => {
    const attempt = (password: string) =>
      request(app).post("/api/auth/login").send({ username: USER, password });
    expect((await attempt("wrong-1")).status).toBe(401);
    expect((await attempt("wrong-2")).status).toBe(401);
    expect((await attempt("wrong-3")).status).toBe(423);
    const res = await attempt(PASS);
    expect(res.status).toBe(423);
    expect(res.body.error.code).toBe("locked");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("allows login again once the lockout expires", async () => {
    await db
      .collection("users")
      .updateOne({ username: USER }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    await login();
  });
});

describe("session protection", () => {
  it("rejects protected routes without a session", async () => {
    for (const res of [
      await request(app).get("/api/auth/me"),
      await request(app).post("/api/auth/logout"),
      await request(app).post("/api/documents/upload").attach("files", pdf("x"), "a.pdf"),
      await request(app).get(`/api/documents/${new ObjectId().toHexString()}/file`),
      await request(app).get("/api/anything"),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("unauthenticated");
    }
  });

  it("rejects a forged cookie", async () => {
    expect((await request(app).get("/api/auth/me").set("Cookie", "sid=forged")).status).toBe(401);
  });

  it("accepts a valid session and rejects it after logout", async () => {
    const cookie = await login();
    const me = await request(app).get("/api/auth/me").set("Cookie", cookie);
    expect(me.status).toBe(200);
    expect(me.body.username).toBe(USER);
    expect((await request(app).post("/api/auth/logout").set("Cookie", cookie)).status).toBe(200);
    expect((await request(app).get("/api/auth/me").set("Cookie", cookie)).status).toBe(401);
  });

  it("rejects an expired session", async () => {
    const cookie = await login();
    await db
      .collection("sessions")
      .updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await request(app).get("/api/auth/me").set("Cookie", cookie)).status).toBe(401);
  });
});

describe("upload", () => {
  let cookie: string[];
  beforeAll(async () => {
    cookie = await login();
  });
  const upload = () => request(app).post("/api/documents/upload").set("Cookie", cookie);

  it("stores a PDF content-addressed, creates the record and serves it back", async () => {
    const file = pdf("invoice 1");
    const res = await upload().attach("files", file, "Invoice 1.pdf");
    expect(res.status).toBe(200);
    const r = res.body.results[0];
    expect(r).toMatchObject({ name: "Invoice 1.pdf", status: "stored" });

    const hash = sha(file);
    const doc = await db.collection("documents").findOne({ _id: new ObjectId(r.id as string) });
    expect(doc).toMatchObject({
      sha256: hash,
      filePath: `${hash.slice(0, 2)}/${hash}.pdf`,
      originalName: "Invoice 1.pdf",
      sizeBytes: file.length,
      vendorId: null,
      docType: null,
      parseStatus: "failed", // not a real PDF, so parsing (Phase 2) cannot read it
    });
    expect(readFileSync(path.join(storeDir, hash.slice(0, 2), `${hash}.pdf`))).toEqual(file);

    const dl = await request(app)
      .get(`/api/documents/${r.id}/file`)
      .set("Cookie", cookie)
      .buffer(true);
    expect(dl.status).toBe(200);
    expect(dl.headers["content-type"]).toBe("application/pdf");
    expect(Buffer.from(dl.body as Buffer)).toEqual(file);
  });

  it("detects a duplicate by content, whatever its name", async () => {
    const file = pdf("invoice 2");
    const first = await upload().attach("files", file, "a.pdf");
    const second = await upload().attach("files", file, "renamed.pdf");
    expect(second.body.results[0]).toEqual({
      name: "renamed.pdf",
      status: "duplicate",
      id: first.body.results[0].id,
    });
    expect(await db.collection("documents").countDocuments({ sha256: sha(file) })).toBe(1);
  });

  it("rejects a non-PDF even with a .pdf extension", async () => {
    const res = await upload().attach("files", Buffer.from("MZ not a pdf"), "evil.pdf");
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ name: "evil.pdf", status: "rejected" });
    expect(await db.collection("documents").countDocuments({ originalName: "evil.pdf" })).toBe(0);
  });

  it("rejects files over the size limit", async () => {
    const big = Buffer.concat([pdf("big"), Buffer.alloc(20 * 1024, 32)]);
    const res = await upload().attach("files", big, "big.pdf");
    expect(res.body.results[0]).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/exceeds/),
    });
  });

  it("returns one result per file, in order, and leaves no temp files", async () => {
    const same = pdf("invoice 3");
    const res = await upload()
      .attach("files", same, "one.pdf")
      .attach("files", Buffer.from("hello"), "two.txt")
      .attach("files", same, "three.pdf");
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual([
      "stored",
      "rejected",
      "duplicate",
    ]);
    const tmp = path.join(storeDir, "tmp");
    expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
  });

  it("removes the temp file when the client aborts mid-upload", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const tmp = path.join(storeDir, "tmp");
    const req = httpRequest({
      port: (server.address() as AddressInfo).port,
      host: "127.0.0.1",
      method: "POST",
      path: "/api/documents/upload",
      headers: {
        cookie: cookie[0]!.split(";")[0],
        "content-type": "multipart/form-data; boundary=XB",
        "content-length": 100_000,
      },
    });
    req.on("error", () => undefined);
    req.write(
      '--XB\r\nContent-Disposition: form-data; name="files"; filename="partial.pdf"\r\n\r\n%PDF-1.4 partial',
    );
    await vi.waitFor(() => expect(readdirSync(tmp)).toHaveLength(1));
    req.destroy();
    await vi.waitFor(() => expect(readdirSync(tmp)).toEqual([]));
    server.close();
  });

  it("validates requests", async () => {
    expect((await upload().send({ a: 1 })).body.error.code).toBe("validation");
    expect((await upload().field("note", "no files")).status).toBe(400);
    const get = (id: string) => request(app).get(`/api/documents/${id}/file`).set("Cookie", cookie);
    expect((await get("not-an-id")).status).toBe(400);
    expect((await get("..%2F..%2Fetc%2Fpasswd")).status).toBe(400);
    expect((await get(new ObjectId().toHexString())).status).toBe(404);
  });
});
