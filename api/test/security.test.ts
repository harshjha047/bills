import { Writable } from "node:stream";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
const GOOD = "http://localhost:3000";
const creds = { username: "accounts", password: "correct-horse-battery" };

beforeAll(async () => {
  t = await startTestApp({ COOKIE_SECURE: "true" });
});
afterAll(() => t.close());

describe("security headers", () => {
  it("sends a locked-down CSP and the standard headers on API responses", async () => {
    const res = await request(t.app).get("/api/health");
    expect(res.headers["content-security-policy"]).toBe(
      "default-src 'none';frame-ancestors 'self'",
    );
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["strict-transport-security"]).toMatch(/max-age=/);
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("cross-site request forgery and CORS", () => {
  it("refuses a state-changing request from another origin", async () => {
    const res = await request(t.app)
      .post("/api/auth/login")
      .set("Origin", "https://evil.example")
      .send(creds);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden_origin");
  });

  it("refuses a cross-site request that sends no Origin", async () => {
    const res = await request(t.app)
      .post("/api/auth/login")
      .set("Sec-Fetch-Site", "cross-site")
      .send(creds);
    expect(res.status).toBe(403);
  });

  it("accepts the allowed origin and answers its preflight; others get no CORS headers", async () => {
    const ok = await request(t.app).post("/api/auth/login").set("Origin", GOOD).send(creds);
    expect(ok.status).toBe(200);
    expect(ok.headers["access-control-allow-origin"]).toBe(GOOD);
    const pre = await request(t.app).options("/api/documents/upload").set("Origin", GOOD);
    expect(pre.status).toBe(204);
    const evil = await request(t.app).get("/api/health").set("Origin", "https://evil.example");
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("takes allowed origins from env, and requires them in production", () => {
    const base = { MONGO_URI: "mongodb://x", STORE_DIR: "s" };
    expect(
      loadConfig({ ...base, ALLOWED_ORIGINS: "https://a.example/, https://b.example" })
        .allowedOrigins,
    ).toEqual(["https://a.example", "https://b.example"]);
    expect(() => loadConfig({ ...base, NODE_ENV: "production" })).toThrow(/ALLOWED_ORIGINS/);
  });
});

describe("session cookie and login limits", () => {
  it("sets the session cookie httpOnly, SameSite=Lax and Secure", async () => {
    const res = await request(t.app).post("/api/auth/login").send(creds);
    const cookie = (res.headers["set-cookie"] as unknown as string[])[0]!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Secure/);
  });

  it("rate-limits login attempts", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      const res = await request(t.app)
        .post("/api/auth/login")
        .send({ username: "nobody", password: "x" });
      statuses.push(res.status);
    }
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("logs", () => {
  it("never contain passwords, session ids or search terms", async () => {
    let out = "";
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const app = createApp(t.db, t.cfg, pino({ level: "info" }, sink), t.ingest, t.audits);
    const login = await request(app)
      .post("/api/auth/login")
      .set("X-Forwarded-For", "10.9.9.9")
      .send(creds);
    const cookie = (login.headers["set-cookie"] as unknown as string[])[0]!;
    const sid = /sid=([^;]+)/.exec(cookie)![1]!;
    await request(app).get("/api/documents?q=BBL272608B054636").set("Cookie", cookie);
    expect(out).toContain("/api/documents");
    expect(out).not.toContain(creds.password);
    expect(out).not.toContain(sid);
    expect(out).not.toContain("BBL272608B054636");
  });
});
