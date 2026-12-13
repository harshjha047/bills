"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { STATUS_LABELS, type AuditRun } from "@/lib/audit";

interface Preview {
  sheets: { name: string; rows: number }[];
  sheet: string;
  headerRow: number;
  headers: { key: string; label: string }[];
  fields: { field: string; label: string; required: boolean }[];
  proposed: Record<string, string>;
  fingerprint: string;
  savedMapping: { _id: string; name: string; fixedVendorId: string | null } | null;
  rowCount: number;
  sample: { rowNo: number; cells: Record<string, string | number | boolean | null> }[];
}
interface Vendor {
  _id: string;
  name: string;
  hasParser: boolean;
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  return body as T;
}

export default function AuditsClient() {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [columns, setColumns] = useState<Record<string, string>>({});
  const [fixedVendorId, setFixedVendorId] = useState("");
  const [name, setName] = useState("");
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [history, setHistory] = useState<AuditRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    call<{ items: Vendor[] }>("/api/vendors")
      .then((j) => setVendors(j.items))
      .catch(() => undefined);
    call<{ items: AuditRun[] }>("/api/audits")
      .then((j) => setHistory(j.items))
      .catch(() => undefined);
  }, []);

  async function load(f: File, sheet?: string) {
    setBusy(true);
    setError("");
    try {
      const body = new FormData();
      if (sheet) body.append("sheet", sheet);
      body.append("file", f);
      const p = await call<Preview>("/api/audits/preview", { method: "POST", body });
      setFile(f);
      setPreview(p);
      setColumns(p.proposed);
      setFixedVendorId(p.savedMapping?.fixedVendorId ?? "");
      setName(p.savedMapping?.name ?? "");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const missing = preview
    ? [
        ...preview.fields.filter((f) => f.required && !columns[f.field]).map((f) => f.label),
        ...(!columns.vendor && !fixedVendorId
          ? ["Vendor (a column, or one vendor for the whole sheet)"]
          : []),
      ]
    : [];

  async function start() {
    if (!file || !preview) return;
    setBusy(true);
    setError("");
    try {
      const body = new FormData();
      body.append("sheet", preview.sheet);
      const mapping = { columns, fixedVendorId: fixedVendorId || null };
      if (name.trim()) {
        const saved = await call<{ _id: string }>("/api/mappings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: name.trim(), fingerprint: preview.fingerprint, ...mapping }),
        });
        body.append("mappingId", saved._id);
      } else {
        body.append("mapping", JSON.stringify(mapping));
      }
      body.append("file", file);
      const { id } = await call<{ id: string }>("/api/audits", { method: "POST", body });
      router.push(`/audits/${id}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Audit an accounts sheet</h1>
      {!preview && (
        <label className="dropzone">
          {busy ? "Reading…" : "Choose the Excel file (.xlsx) to audit"}
          <input
            className="visually-hidden"
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void load(f);
              e.target.value = "";
            }}
          />
        </label>
      )}
      <p className="error" role="alert">
        {error}
      </p>

      {preview && file && (
        <section className="card mapping">
          <div className="mapping-head">
            <strong>{file.name}</strong>
            {preview.sheets.length > 1 && (
              <label>
                Sheet{" "}
                <select
                  value={preview.sheet}
                  disabled={busy}
                  onChange={(e) => void load(file, e.target.value)}
                >
                  {preview.sheets.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <span>
              Header in row {preview.headerRow} · {preview.rowCount} rows below it
            </span>
            <button type="button" onClick={() => (setPreview(null), setFile(null))}>
              Choose another file
            </button>
          </div>
          {preview.savedMapping ? (
            <p className="note">
              This layout was mapped before as <strong>{preview.savedMapping.name}</strong>. Check
              the columns and start.
            </p>
          ) : (
            <p className="note">
              Columns were matched by their names. Check them, and name the mapping to reuse it next
              time.
            </p>
          )}

          <div className="mapping-grid">
            {preview.fields.map((f) => (
              <label key={f.field}>
                <span>
                  {f.label}
                  {f.required && <abbr title="required"> *</abbr>}
                </span>
                <select
                  value={columns[f.field] ?? ""}
                  onChange={(e) =>
                    setColumns(
                      (c) =>
                        ({ ...c, [f.field]: e.target.value || undefined }) as Record<
                          string,
                          string
                        >,
                    )
                  }
                >
                  <option value="">— not in this sheet —</option>
                  {preview.headers.map((h) => (
                    <option key={h.key} value={h.key}>
                      {h.label.trim() || h.key}
                      {h.key.includes("#") ? ` (column ${h.key.split("#")[1]})` : ""}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <label>
              <span>Or one vendor for the whole sheet</span>
              <select value={fixedVendorId} onChange={(e) => setFixedVendorId(e.target.value)}>
                <option value="">— use the vendor column —</option>
                {vendors.map((v) => (
                  <option key={v._id} value={v._id}>
                    {v.name}
                    {v.hasParser ? "" : " (not checkable yet)"}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Save this mapping as</span>
              <input
                value={name}
                placeholder="e.g. Purchase register"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </div>

          <div className="sample">
            <table>
              <caption>First rows of “{preview.sheet}”</caption>
              <thead>
                <tr>
                  <th>Row</th>
                  {preview.headers.map((h) => (
                    <th
                      key={h.key}
                      className={Object.values(columns).includes(h.key) ? "mapped" : undefined}
                    >
                      {h.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.sample.map((r) => (
                  <tr key={r.rowNo}>
                    <td>{r.rowNo}</td>
                    {preview.headers.map((h) => (
                      <td key={h.key}>{String(r.cells[h.key] ?? "")}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {missing.length > 0 && <p className="error">Still needed: {missing.join(", ")}</p>}
          <button
            type="button"
            className="primary"
            disabled={busy || missing.length > 0}
            onClick={() => void start()}
          >
            {busy ? "Starting…" : "Start audit"}
          </button>
        </section>
      )}

      <h2>Past audits</h2>
      {history.length === 0 ? (
        <p>No audits yet.</p>
      ) : (
        <table className="results-table">
          <thead>
            <tr>
              <th>Run</th>
              <th>File</th>
              <th>Sheet</th>
              <th className="num">Rows</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {history.map((h) => (
              <tr key={h._id}>
                <td>
                  <Link href={`/audits/${h._id}`}>
                    {new Date(h.createdAt).toLocaleString("en-IN")}
                  </Link>
                </td>
                <td>{h.file.originalName}</td>
                <td>{h.sheetName}</td>
                <td className="num">{h.progress.total}</td>
                <td>
                  {h.status !== "done"
                    ? h.status
                    : Object.entries(h.counts)
                        .map(
                          ([s, n]) =>
                            `${n} ${STATUS_LABELS[s as keyof typeof STATUS_LABELS].toLowerCase()}`,
                        )
                        .join(" · ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
