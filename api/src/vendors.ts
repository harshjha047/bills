import { Router } from "express";
import { MongoServerError, ObjectId, type Db } from "mongodb";
import { z } from "zod";
import { HttpError } from "./errors.js";
import { parsers } from "./parsers/index.js";
import { GSTIN } from "./parsers/util.js";
import { validated } from "./search.js";

export interface VendorRecord {
  _id?: ObjectId;
  name: string;
  aliases: string[];
  aliasKeys: string[]; // normalised aliases, used for matching
  hasParser: boolean; // false: bills can be stored, but the audit cannot check them against a PDF
  matchSource: "document" | "statement"; // audit rows are checked against bills, or against a statement
  tdsRate: number; // fraction of the taxable amount, e.g. 0.02
  gstin?: string | null;
  seedVersion?: number;
}

export const DEFAULT_TDS_RATE = 0.02;
/** Bump when the seeded aliases change, so they are merged in once more. */
const SEED_VERSION = 2;

/**
 * Matching key: case-insensitive, trimmed, inner spaces collapsed, dots and commas ignored, and
 * "limited"/"private" treated as "ltd"/"pvt". " Bharti  AIRTEL Limited. " -> "bharti airtel ltd".
 */
export const vendorKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/[.,]/g, " ")
    .replace(/\blimited\b/g, "ltd")
    .replace(/\bprivate\b/g, "pvt")
    .replace(/\s+/g, " ")
    .trim();

const keysOf = (aliases: string[]) => [...new Set(aliases.map(vendorKey))];

/**
 * One vendor per parser. An existing vendor is found by name or by any alias (so the earlier "Extreme IX"
 * record becomes "Extreme Infocom Pvt. Ltd."). Seeded aliases are merged in once per SEED_VERSION, so an
 * alias removed in the vendor screen stays removed. hasParser and matchSource always follow the code.
 */
export async function seedVendors(db: Db) {
  const vendors = db.collection<VendorRecord>("vendors");
  for (const p of parsers) {
    const seedAliases = [...new Set([p.vendor.name, ...p.vendor.aliases])];
    const fixed = {
      name: p.vendor.name,
      hasParser: true,
      matchSource: p.vendor.matchSource ?? "document",
    } as const;
    const existing = await vendors.findOne({
      $or: [{ name: p.vendor.name }, { aliasKeys: { $in: keysOf(seedAliases) } }],
    });
    if (!existing) {
      await vendors.insertOne({
        ...fixed,
        aliases: seedAliases,
        aliasKeys: keysOf(seedAliases),
        tdsRate: DEFAULT_TDS_RATE,
        gstin: null,
        seedVersion: SEED_VERSION,
      });
      continue;
    }
    const merge = (existing.seedVersion ?? 0) < SEED_VERSION;
    const aliases = merge ? [...new Set([...existing.aliases, ...seedAliases])] : existing.aliases;
    await vendors.updateOne(
      { _id: existing._id },
      {
        $set: {
          ...fixed,
          aliases: aliases.includes(p.vendor.name) ? aliases : [p.vendor.name, ...aliases],
          aliasKeys: keysOf([p.vendor.name, ...aliases]),
          seedVersion: Math.max(existing.seedVersion ?? 0, SEED_VERSION),
          ...(existing.tdsRate === undefined && { tdsRate: DEFAULT_TDS_RATE }),
        },
      },
    );
  }
  // Vendors created by hand (or by earlier versions) without these fields get the defaults.
  await vendors.updateMany(
    { matchSource: { $exists: false } },
    { $set: { matchSource: "document" } },
  );
  await vendors.updateMany({ hasParser: { $exists: false } }, { $set: { hasParser: false } });
  await vendors.updateMany(
    { tdsRate: { $exists: false } },
    { $set: { tdsRate: DEFAULT_TDS_RATE } },
  );
}

export async function findVendorId(db: Db, name: string) {
  const v = await db
    .collection<VendorRecord>("vendors")
    .findOne({ aliasKeys: vendorKey(name) }, { projection: { _id: 1 } });
  return v?._id ?? null;
}

/** All vendors by alias key, for resolving many names at once. */
export async function vendorIndex(db: Db) {
  const index = new Map<string, VendorRecord>();
  for (const v of await db.collection<VendorRecord>("vendors").find().toArray()) {
    for (const k of v.aliasKeys) index.set(k, v);
  }
  return index;
}

const alias = z.string().trim().min(1).max(120);
const gstin = z
  .string()
  .trim()
  .toUpperCase()
  .refine((g) => g === "" || GSTIN.test(g), "must be a 15-character GSTIN")
  .transform((g) => g || null);
const tdsRate = z.number().min(0).max(0.2); // a fraction: 0.02 is 2%
const createSchema = z.object({
  name: alias,
  aliases: z.array(alias).max(50).default([]),
  gstin: gstin.optional(),
  tdsRate: tdsRate.default(DEFAULT_TDS_RATE),
});
const patchSchema = z.object({ tdsRate: tdsRate.optional(), gstin: gstin.optional() });

export function vendorsRouter(db: Db) {
  const vendors = db.collection<VendorRecord>("vendors");
  const router = Router();

  const load = async (raw: string | undefined) => {
    if (!/^[a-f0-9]{24}$/i.test(raw ?? ""))
      throw new HttpError(400, "validation", "Invalid vendor id");
    const v = await vendors.findOne({ _id: new ObjectId(raw) });
    if (!v) throw new HttpError(404, "not_found", "Vendor not found");
    return v;
  };
  /** Each alias belongs to one vendor only. */
  const assertFree = async (keys: string[], exceptId?: ObjectId) => {
    const other = await vendors.findOne({
      aliasKeys: { $in: keys },
      ...(exceptId && { _id: { $ne: exceptId } }),
    });
    if (other) throw new HttpError(409, "conflict", `That name already belongs to ${other.name}`);
  };
  const conflict = (err: unknown) => {
    if (err instanceof MongoServerError && err.code === 11000) {
      throw new HttpError(409, "conflict", "That name already belongs to another vendor");
    }
    throw err;
  };

  router.get("/", async (_req, res) => {
    const counts = new Map(
      (
        await db
          .collection("documents")
          .aggregate<{ _id: ObjectId; n: number }>([
            { $match: { vendorId: { $ne: null } } },
            { $group: { _id: "$vendorId", n: { $sum: 1 } } },
          ])
          .toArray()
      ).map((c) => [c._id.toHexString(), c.n]),
    );
    const items = await vendors
      .find({}, { projection: { aliasKeys: 0, seedVersion: 0 } })
      .sort({ name: 1 })
      .toArray();
    res.json({
      items: items.map((v) => ({ ...v, documents: counts.get(v._id!.toHexString()) ?? 0 })),
    });
  });

  /** Vendors created here have no parser: their bills go to the review queue and are typed in there. */
  router.post("/", async (req, res) => {
    const b = validated(createSchema, req.body);
    const aliases = [...new Set([b.name, ...b.aliases])];
    await assertFree(keysOf(aliases));
    const v: VendorRecord = {
      name: b.name,
      aliases,
      aliasKeys: keysOf(aliases),
      hasParser: false,
      matchSource: "document",
      tdsRate: b.tdsRate,
      gstin: b.gstin ?? null,
    };
    const { insertedId } = await vendors.insertOne(v).catch(conflict);
    res.status(201).json({ ...v, _id: insertedId });
  });

  router.patch("/:id", async (req, res) => {
    const v = await load(req.params.id);
    const b = validated(patchSchema, req.body);
    await vendors.updateOne({ _id: v._id }, { $set: b });
    res.json({ ...v, ...b });
  });

  router.post("/:id/aliases", async (req, res) => {
    const v = await load(req.params.id);
    const { alias: a } = validated(z.object({ alias }), req.body);
    if (v.aliasKeys.includes(vendorKey(a)))
      throw new HttpError(409, "conflict", `${v.name} already has that name`);
    await assertFree([vendorKey(a)], v._id);
    await vendors
      .updateOne({ _id: v._id }, { $push: { aliases: a }, $addToSet: { aliasKeys: vendorKey(a) } })
      .catch(conflict);
    res.json(await vendors.findOne({ _id: v._id }, { projection: { aliasKeys: 0 } }));
  });

  router.delete("/:id/aliases", async (req, res) => {
    const v = await load(req.params.id);
    const a = typeof req.query.alias === "string" ? req.query.alias : "";
    if (!v.aliases.includes(a)) throw new HttpError(404, "not_found", "No such alias");
    if (a === v.name)
      throw new HttpError(400, "validation", "The vendor's own name cannot be removed");
    const aliases = v.aliases.filter((x) => x !== a);
    await vendors.updateOne({ _id: v._id }, { $set: { aliases, aliasKeys: keysOf(aliases) } });
    res.json(await vendors.findOne({ _id: v._id }, { projection: { aliasKeys: 0 } }));
  });

  return router;
}
