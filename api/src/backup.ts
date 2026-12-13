import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Db } from "mongodb";
import { repoRoot } from "./config.js";
import type { DocumentRecord } from "./db.js";

const DAILY = /^\d{4}-\d{2}-\d{2}$/;

export const today = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Complete daily backups in BACKUP_DIR, oldest first. */
export async function listBackups(backupDir: string) {
  const entries = await readdir(backupDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && DAILY.test(e.name))
    .map((e) => e.name)
    .sort();
}

/**
 * Copies the PDF store to dest. Files already in the previous backup are hard-linked instead of
 * copied: the store is content-addressed, so the same path always holds the same bytes.
 * Falls back to a copy where links are not possible (other volume, FAT/exFAT drives).
 */
export async function snapshotStore(src: string, dest: string, prev?: string) {
  let copied = 0;
  let linked = 0;
  const entries = await readdir(src, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isFile()) continue;
    const rel = path.relative(src, path.join(e.parentPath, e.name));
    if (rel.split(path.sep)[0] === "tmp") continue; // in-flight uploads
    const to = path.join(dest, rel);
    await mkdir(path.dirname(to), { recursive: true });
    if (prev && (await stat(path.join(prev, rel)).catch(() => null))) {
      try {
        await link(path.join(prev, rel), to);
        linked++;
        continue;
      } catch {
        // fall through to copy
      }
    }
    await copyFile(path.join(src, rel), to);
    copied++;
  }
  return { copied, linked };
}

/** Deletes the oldest daily backups beyond `keep`, plus leftovers of interrupted runs. */
export async function pruneBackups(backupDir: string, keep: number) {
  const all = await listBackups(backupDir);
  const removed = all.slice(0, Math.max(0, all.length - keep));
  for (const name of removed)
    await rm(path.join(backupDir, name), { recursive: true, force: true });
  for (const e of await readdir(backupDir).catch(() => [])) {
    if (e.endsWith(".partial")) await rm(path.join(backupDir, e), { recursive: true, force: true });
  }
  return removed;
}

export async function sha256File(file: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** Re-hashes every file the database knows about and compares with its stored sha256. */
export async function verifyStore(db: Db, storeDir: string) {
  const missing: string[] = [];
  const mismatched: string[] = [];
  let checked = 0;
  const cursor = db
    .collection<DocumentRecord>("documents")
    .find({}, { projection: { sha256: 1, filePath: 1 } });
  for await (const doc of cursor) {
    checked++;
    const actual = await sha256File(path.join(storeDir, doc.filePath)).catch(() => null);
    if (actual === null) missing.push(doc.filePath);
    else if (actual !== doc.sha256) mismatched.push(doc.filePath);
  }
  return { checked, missing, mismatched };
}

/**
 * Runs mongodump/mongorestore inside the Compose `mongo` container, as its root user.
 * Credentials come from the container's own environment, so they never appear on the host command line.
 */
export function mongoTool(
  tool: "mongodump" | "mongorestore",
  io: { stdout?: Writable; stdin?: Readable },
) {
  const args = tool === "mongodump" ? '--db "$MONGO_DB"' : '--nsInclude "$MONGO_DB.*" --drop';
  const cmd = `exec ${tool} --quiet --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip ${args}`;
  const child = spawn("docker", ["compose", "exec", "-T", "mongo", "sh", "-c", cmd], {
    cwd: repoRoot,
    stdio: [io.stdin ? "pipe" : "ignore", io.stdout ? "pipe" : "inherit", "inherit"],
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${tool} exited with code ${code}`)),
    );
  });
  return Promise.all([
    exited,
    io.stdout && child.stdout ? pipeline(child.stdout, io.stdout) : null,
    io.stdin && child.stdin ? pipeline(io.stdin, child.stdin) : null,
  ]);
}
