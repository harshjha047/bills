"use client";

import { useCallback, useEffect, useState } from "react";

interface Vendor {
  _id: string;
  name: string;
  aliases: string[];
  gstin: string | null;
  tdsRate: number;
  hasParser: boolean;
  matchSource: "document" | "statement";
  documents: number;
}

async function call(url: string, method: string, body?: object) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
  return j;
}

export default function VendorsClient() {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", aliases: "", gstin: "", tds: "2" });
  const load = useCallback(() => {
    call("/api/vendors", "GET")
      .then((j) => setVendors(j.items))
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const act = (p: Promise<unknown>) =>
    p.then(() => (setError(""), load())).catch((e: Error) => setError(e.message));

  return (
    <>
      <h1>Vendors</h1>
      <p className="note">
        Names in accounts sheets and on bills are matched to a vendor through its aliases (ignoring
        case, spaces, dots and “Limited/Ltd”). Parser and matching are set by the app.
      </p>
      <p className="error" role="alert">
        {error}
      </p>
      <table className="results-table vendors">
        <thead>
          <tr>
            <th>Vendor</th>
            <th>Aliases</th>
            <th>GSTIN</th>
            <th>TDS %</th>
            <th>Parser</th>
            <th>Checked against</th>
            <th className="num">Files</th>
          </tr>
        </thead>
        <tbody>
          {vendors.map((v) => (
            <VendorRow key={v._id} v={v} act={act} />
          ))}
        </tbody>
      </table>

      <form
        className="card new-vendor"
        onSubmit={(e) => {
          e.preventDefault();
          void act(
            call("/api/vendors", "POST", {
              name: form.name,
              aliases: form.aliases
                .split(",")
                .map((a) => a.trim())
                .filter(Boolean),
              gstin: form.gstin,
              tdsRate: Number(form.tds) / 100,
            }).then(() => setForm({ name: "", aliases: "", gstin: "", tds: "2" })),
          );
        }}
      >
        <h2>Add a vendor</h2>
        <label>
          Name
          <input
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            required
          />
        </label>
        <label>
          Other spellings (comma-separated)
          <input
            value={form.aliases}
            onChange={(e) => setForm({ ...form, aliases: e.target.value })}
          />
        </label>
        <label>
          GSTIN (optional)
          <input value={form.gstin} onChange={(e) => setForm({ ...form, gstin: e.target.value })} />
        </label>
        <label>
          TDS %
          <input
            inputMode="decimal"
            value={form.tds}
            onChange={(e) => setForm({ ...form, tds: e.target.value })}
          />
        </label>
        <button type="submit" className="primary">
          Add vendor
        </button>
        <p className="note">
          A vendor added here has no parser: its bills go to the review queue, where you type the
          values.
        </p>
      </form>
    </>
  );
}

function VendorRow({ v, act }: { v: Vendor; act: (p: Promise<unknown>) => Promise<unknown> }) {
  const [alias, setAlias] = useState("");
  const [tds, setTds] = useState(String(+(v.tdsRate * 100).toFixed(4)));
  const [gstin, setGstin] = useState(v.gstin ?? "");
  const base = `/api/vendors/${v._id}`;
  return (
    <tr>
      <td>
        <strong>{v.name}</strong>
      </td>
      <td>
        <ul className="chips">
          {v.aliases.map((a) => (
            <li key={a}>
              {a.trim() === a ? a : `“${a}”`}
              {a !== v.name && (
                <button
                  type="button"
                  aria-label={`Remove alias ${a}`}
                  onClick={() =>
                    void act(call(`${base}/aliases?alias=${encodeURIComponent(a)}`, "DELETE"))
                  }
                >
                  ×
                </button>
              )}
            </li>
          ))}
        </ul>
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            void act(call(`${base}/aliases`, "POST", { alias }).then(() => setAlias("")));
          }}
        >
          <input
            aria-label={`New alias for ${v.name}`}
            placeholder="Add alias"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
          />
          <button type="submit" disabled={!alias.trim()}>
            Add
          </button>
        </form>
      </td>
      <td>
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            void act(call(base, "PATCH", { gstin }));
          }}
        >
          <input
            aria-label={`GSTIN of ${v.name}`}
            value={gstin}
            onChange={(e) => setGstin(e.target.value)}
            size={16}
          />
          <button type="submit" disabled={gstin === (v.gstin ?? "")}>
            Save
          </button>
        </form>
      </td>
      <td>
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            void act(call(base, "PATCH", { tdsRate: Number(tds) / 100 }));
          }}
        >
          <input
            aria-label={`TDS percent for ${v.name}`}
            inputMode="decimal"
            value={tds}
            onChange={(e) => setTds(e.target.value)}
            size={4}
          />
          <button type="submit" disabled={Number(tds) / 100 === v.tdsRate}>
            Save
          </button>
        </form>
      </td>
      <td>{v.hasParser ? "Yes" : "No"}</td>
      <td>{v.matchSource === "statement" ? "Statement" : "Bills"}</td>
      <td className="num">{v.documents}</td>
    </tr>
  );
}
