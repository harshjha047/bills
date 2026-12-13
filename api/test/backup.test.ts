import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  listBackups,
  pruneBackups,
  sha256File,
  snapshotStore,
  today,
  verifyStore,
} from "../src/backup.js";

let root: string;
const p = (...parts: string[]) => path.join(root, ...parts);
const put = (file: string, data: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
};

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "bills-backup-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("snapshotStore", () => {
  it("copies the store, skips temp uploads, and hard-links files the previous backup has", async () => {
    put(p("store", "aa", "aa1.pdf"), "one");
    put(p("store", "bb", "bb1.pdf"), "two");
    put(p("store", "tmp", "x.part"), "partial");

    expect(await snapshotStore(p("store"), p("b1", "store"))).toEqual({ copied: 2, linked: 0 });
    expect(readFileSync(p("b1", "store", "bb", "bb1.pdf"), "utf8")).toBe("two");
    expect(await readdir(p("b1", "store"))).not.toContain("tmp");

    put(p("store", "cc", "cc1.pdf"), "three");
    expect(await snapshotStore(p("store"), p("b2", "store"), p("b1", "store"))).toEqual({
      copied: 1,
      linked: 2,
    });
    expect(statSync(p("b2", "store", "aa", "aa1.pdf")).ino).toBe(
      statSync(p("b1", "store", "aa", "aa1.pdf")).ino,
    );
  });

  it("handles a store that does not exist yet", async () => {
    expect(await snapshotStore(p("nope"), p("b3", "store"))).toEqual({ copied: 0, linked: 0 });
  });
});

describe("pruneBackups", () => {
  it("keeps the newest N daily backups and removes interrupted ones", async () => {
    const dir = p("backups");
    for (const d of ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04.partial", "notes"]) {
      mkdirSync(path.join(dir, d), { recursive: true });
    }
    expect(await pruneBackups(dir, 2)).toEqual(["2026-01-01"]);
    expect(await listBackups(dir)).toEqual(["2026-01-02", "2026-01-03"]);
    expect((await readdir(dir)).sort()).toEqual(["2026-01-02", "2026-01-03", "notes"]);
  });

  it("names backups by local date", () => {
    expect(today(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});

describe("verifyStore", () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = await new MongoClient(mongod.getUri()).connect();
  });
  afterAll(async () => {
    await client.close();
    await mongod.stop();
  });

  it("reports missing and tampered files", async () => {
    const store = p("vstore");
    put(path.join(store, "ok.pdf"), "good");
    put(path.join(store, "bad.pdf"), "tampered");
    const db = client.db("verify");
    await db.collection("documents").insertMany([
      { sha256: await sha256File(path.join(store, "ok.pdf")), filePath: "ok.pdf" },
      { sha256: "0".repeat(64), filePath: "bad.pdf" },
      { sha256: "1".repeat(64), filePath: "gone.pdf" },
    ]);
    expect(await verifyStore(db, store)).toEqual({
      checked: 3,
      missing: ["gone.pdf"],
      mismatched: ["bad.pdf"],
    });
  });
});
