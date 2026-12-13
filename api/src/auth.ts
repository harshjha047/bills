import { createHash, randomBytes } from "node:crypto";
import argon2 from "argon2";
import { Router, type Request, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import type { Db } from "mongodb";
import type { Logger } from "pino";
import { z } from "zod";
import type { Config } from "./config.js";
import type { SessionRecord, UserRecord } from "./db.js";
import { HttpError, sendError } from "./errors.js";

export const SESSION_COOKIE = "sid";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function readCookie(req: Request, name: string) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Creates the single user from env on first start. Never overwrites an existing user. */
export async function ensureAdmin(db: Db, cfg: Config, log: Logger) {
  const users = db.collection<UserRecord>("users");
  if (await users.countDocuments({}, { limit: 1 })) return;
  if (!cfg.ADMIN_USERNAME || !cfg.ADMIN_PASSWORD) {
    throw new Error(
      "No user exists yet: set ADMIN_USERNAME and ADMIN_PASSWORD for the first start",
    );
  }
  await users.insertOne({
    username: cfg.ADMIN_USERNAME,
    passwordHash: await argon2.hash(cfg.ADMIN_PASSWORD, { type: argon2.argon2id }),
    failedLogins: 0,
    lockedUntil: null,
    createdAt: new Date(),
  });
  log.info({ username: cfg.ADMIN_USERNAME }, "created initial user");
}

export function requireAuth(db: Db): RequestHandler {
  const sessions = db.collection<SessionRecord>("sessions");
  return async (req, res, next) => {
    const token = readCookie(req, SESSION_COOKIE);
    // The TTL index deletes expired sessions lazily, so also check expiry here.
    const session = token
      ? await sessions.findOne({ _id: hashToken(token), expiresAt: { $gt: new Date() } })
      : null;
    if (!session) return sendError(res, 401, "unauthenticated", "Login required");
    res.locals.session = session;
    next();
  };
}

const loginBody = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

export function authRouter(db: Db, cfg: Config) {
  const users = db.collection<UserRecord>("users");
  const sessions = db.collection<SessionRecord>("sessions");
  // Verified against when the username is unknown, so response time doesn't reveal it.
  const dummyHash = argon2.hash(randomBytes(16).toString("hex"), { type: argon2.argon2id });
  const router = Router();

  const loginLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) =>
      sendError(res, 429, "rate_limited", "Too many login attempts, try later"),
  });

  router.post("/login", loginLimiter, async (req, res) => {
    const body = loginBody.safeParse(req.body);
    if (!body.success) throw new HttpError(400, "validation", "username and password are required");
    const { username, password } = body.data;
    const now = new Date();

    const user = await users.findOne({ username });
    if (user?.lockedUntil && user.lockedUntil > now) {
      throw new HttpError(423, "locked", "Too many failed attempts. Try again later.");
    }
    const ok = user
      ? await argon2.verify(user.passwordHash, password)
      : (await argon2.verify(await dummyHash, password), false);

    if (!user || !ok) {
      if (user) {
        const updated = await users.findOneAndUpdate(
          { _id: user._id },
          { $inc: { failedLogins: 1 } },
          { returnDocument: "after" },
        );
        if (updated && updated.failedLogins >= cfg.LOGIN_MAX_FAILURES) {
          const lockedUntil = new Date(now.getTime() + cfg.LOGIN_LOCKOUT_MINUTES * 60_000);
          await users.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lockedUntil } });
          req.log.warn({ username }, "account locked after repeated failed logins");
          throw new HttpError(423, "locked", "Too many failed attempts. Try again later.");
        }
      }
      throw new HttpError(401, "invalid_credentials", "Invalid username or password");
    }

    await users.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lockedUntil: null } });
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + cfg.SESSION_TTL_HOURS * 3_600_000);
    await sessions.insertOne({ _id: hashToken(token), userId: user._id, username, expiresAt });
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: cfg.cookieSecure,
      path: "/",
      expires: expiresAt,
    });
    res.json({ username });
  });

  router.use(requireAuth(db));

  router.get("/me", (_req, res) => {
    const s = res.locals.session as SessionRecord;
    res.json({ username: s.username, expiresAt: s.expiresAt });
  });

  router.post("/logout", async (_req, res) => {
    await sessions.deleteOne({ _id: (res.locals.session as SessionRecord)._id });
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      sameSite: "lax",
      secure: cfg.cookieSecure,
      path: "/",
    });
    res.json({ ok: true });
  });

  return router;
}
