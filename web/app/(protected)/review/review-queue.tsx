"use client";

import { useCallback, useEffect, useState } from "react";
import { formatDate, formatPaise, statusLabel, typeLabel } from "@/lib/format";

const REASONS = [
  ["unknown_vendor", "Unknown vendor"],
  ["validation_failed", "Validation failed"],
  ["no_text", "No text layer"],
  ["unreadable", "Unreadable"],
  ["other", "Other"],
] as const;
type Reason = (typeof REASONS)[number][0];

interface Item {
  _id: string;
  originalName: string;
  vendor: string | null;
  docType: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  total: number | null;
  parseStatus: string;
  parseErrors: string[];
  reviewReason: Reason | null;
}
interface List {
  items: Item[];
  total: number;
  page: number;
  pages: number;
  counts: Record<Reason, number>;
}
interface Vendor {
  _id: string;
  name: string;
}

export default function ReviewQueue() {
  const [reason, setReason] = useState<Reason | "">("");
  const [vendorId, setVendorId] = useState("");
  const [page, setPage] = useState(1);
  const [list, setList] = useState<List | null>(null);
  const [error, setError] = useState("");
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkVendor, setBulkVendor] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    fetch("/api/vendors")
      .then((r) => r.json())
      .then((j) => setVendors(j.items ?? []))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const q = new URLSearchParams({ page: String(page), pageSize: "50" });
    if (reason) q.set("reason", reason);
    if (vendorId) q.set("vendorId", vendorId);
    fetch(`/api/review?${q}`, { signal: ctrl.signal })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
        setList(j);
      })
      .catch((e: Error) => e.name !== "AbortError" && setError(e.message));
    return () => ctrl.abort();
  }, [reason, vendorId, page, version]);

  const items = list?.items ?? [];
  const next = (id: string) => {
    const i = items.findIndex((x) => x._id === id);
    setOpenId(items[i + 1]?._id ?? null);
  };

  async function assignBulk() {
    setError("");
    const res = await fetch("/api/review/assign-vendor", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [...selected], vendorId: bulkVendor }),
    });
    const j = await res.json();
    if (!res.ok) return setError(j?.error?.message ?? `HTTP ${res.status}`);
    setSelected(new Set());
    refresh();
  }

  const totalAll = list ? Object.values(list.counts).reduce((a, b) => a + b, 0) : 0;
  return (
    <section className={openId ? "search with-pane" : "search"}>
      <div className="search-main">
        <h1>Review queue</h1>
        <p className="note">
          Files the parsers could not read with confidence. Fix the fields, then approve.
        </p>
        <div className="cards" role="group" aria-label="Filter by reason">
          <button
            type="button"
            className={`stat ${!reason ? "active" : ""}`}
            onClick={() => (setReason(""), setPage(1))}
          >
            <strong>{totalAll}</strong> All
          </button>
          {REASONS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`stat ${reason === key ? "active" : ""}`}
              aria-pressed={reason === key}
              onClick={() => (setReason(key), setPage(1))}
            >
              <strong>{list?.counts[key] ?? 0}</strong> {label}
            </button>
          ))}
        </div>
        <div className="toolbar">
          <label>
            Vendor{" "}
            <select value={vendorId} onChange={(e) => (setVendorId(e.target.value), setPage(1))}>
              <option value="">All</option>
              {vendors.map((v) => (
                <option key={v._id} value={v._id}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>
          {selected.size > 0 && (
            <>
              <span>{selected.size} selected:</span>
              <select
                aria-label="Vendor for the selected files"
                value={bulkVendor}
                onChange={(e) => setBulkVendor(e.target.value)}
              >
                <option value="">Choose a vendor…</option>
                {vendors.map((v) => (
                  <option key={v._id} value={v._id}>
                    {v.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="primary"
                disabled={!bulkVendor}
                onClick={() => void assignBulk()}
              >
                Assign vendor
              </button>
            </>
          )}
        </div>
        <p className="error" role="alert">
          {error}
        </p>
        <table className="results-table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Select all on this page"
                  checked={items.length > 0 && items.every((i) => selected.has(i._id))}
                  onChange={(e) =>
                    setSelected(e.target.checked ? new Set(items.map((i) => i._id)) : new Set())
                  }
                />
              </th>
              <th>File</th>
              <th>Vendor</th>
              <th>Status</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr
                key={d._id}
                className={openId === d._id ? "open" : undefined}
                onClick={() => setOpenId(d._id)}
              >
                <td onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${d.originalName}`}
                    checked={selected.has(d._id)}
                    onChange={() =>
                      setSelected((s) => {
                        const n = new Set(s);
                        if (n.has(d._id)) n.delete(d._id);
                        else n.add(d._id);
                        return n;
                      })
                    }
                  />
                </td>
                <td>
                  <button type="button" className="link" onClick={() => setOpenId(d._id)}>
                    {d.originalName}
                  </button>
                </td>
                <td>{d.vendor ?? "—"}</td>
                <td className={`status-${d.parseStatus}`}>{statusLabel(d.parseStatus)}</td>
                <td>{d.parseErrors.slice(0, 2).join("; ")}</td>
              </tr>
            ))}
            {list && items.length === 0 && (
              <tr>
                <td colSpan={5}>Nothing to review.</td>
              </tr>
            )}
          </tbody>
        </table>
        {list && list.pages > 1 && (
          <nav className="pager" aria-label="Pages">
            <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </button>
            <span>
              Page {list.page} of {list.pages}
            </span>
            <button
              type="button"
              disabled={page >= list.pages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </button>
          </nav>
        )}
      </div>
      {openId && (
        <ReviewPane
          key={`${openId}-${version}`}
          id={openId}
          vendors={vendors}
          onClose={() => setOpenId(null)}
          onSkip={() => next(openId)}
          onDone={() => {
            next(openId);
            refresh();
          }}
          onChanged={refresh}
        />
      )}
    </section>
  );
}

interface Doc {
  _id: string;
  originalName: string;
  vendorId: string | null;
  vendor: string | null;
  docType: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  taxable: number | null;
  cgst: number | null;
  sgst: number | null;
  igst: number | null;
  total: number | null;
  parseStatus: string;
  parseErrors?: string[];
  warnings?: string[];
  textPreview: string[];
  edits?: { at: string; action: string; note?: string }[];
}

const MONEY = ["taxable", "cgst", "sgst", "igst", "total"] as const;
const rupees = (p: number | null) => (p === null ? "" : (p / 100).toFixed(2));

function ReviewPane(props: {
  id: string;
  vendors: Vendor[];
  onClose: () => void;
  onSkip: () => void;
  onDone: () => void;
  onChanged: () => void;
}) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<string | null>(null); // message asking for "approve anyway"
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`/api/documents/${props.id}`)
      .then((r) => r.json())
      .then((d: Doc) => {
        setDoc(d);
        setForm({
          vendorId: d.vendorId ?? "",
          docType: d.docType ?? "invoice",
          invoiceNo: d.invoiceNo ?? "",
          invoiceDate: d.invoiceDate ?? "",
          dueDate: d.dueDate ?? "",
          ...Object.fromEntries(MONEY.map((f) => [f, rupees(d[f])])),
        });
      })
      .catch(() => setMessage("Could not load the document"));
  }, [props.id]);

  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const post = async (url: string, body?: object) => {
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      return { res, json: await res.json().catch(() => null) };
    } finally {
      setBusy(false);
    }
  };

  async function approve(anyway: boolean) {
    const fields = {
      vendorId: form.vendorId,
      docType: form.docType,
      invoiceNo: form.invoiceNo || undefined,
      invoiceDate: form.invoiceDate || undefined,
      dueDate: form.dueDate || null,
      ...Object.fromEntries(MONEY.map((f) => [f, form[f]?.trim() ? form[f] : null])),
    };
    const { res, json } = await post(`/api/review/${props.id}/approve`, {
      fields,
      approveAnyway: anyway,
      note: note || undefined,
    });
    if (res.ok) return props.onDone();
    if (json?.error?.code === "needs_confirmation") return setConfirm(json.error.message);
    setMessage(json?.error?.message ?? `HTTP ${res.status}`);
  }

  async function reparse() {
    const { res, json } = await post(`/api/review/${props.id}/reparse`);
    if (!res.ok) return setMessage(json?.error?.message ?? `HTTP ${res.status}`);
    setMessage(
      json.changed
        ? `Parsed again: now ${statusLabel(json.parseStatus)}.`
        : "Parsed again: no change.",
    );
    props.onChanged();
  }

  async function assign() {
    const { res, json } = await post("/api/review/assign-vendor", {
      ids: [props.id],
      vendorId: form.vendorId,
    });
    setMessage(res.ok ? "Vendor assigned." : (json?.error?.message ?? `HTTP ${res.status}`));
    if (res.ok) props.onChanged();
  }

  const statement = form.docType === "statement";
  return (
    <aside className="pane" aria-label="Review document">
      <div className="pane-head">
        <strong>{doc?.originalName ?? "Loading…"}</strong>
        <a href={`/api/documents/${props.id}/file`} target="_blank" rel="noreferrer">
          Open PDF
        </a>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </div>
      <div className="pane-body review-body">
        <iframe src={`/api/documents/${props.id}/file`} title="PDF to review" />
        <div className="fields">
          {doc && (
            <>
              <p className={`status-${doc.parseStatus}`}>
                {statusLabel(doc.parseStatus)} · {typeLabel(doc.docType)}
                {(doc.edits?.length ?? 0) > 0 && ` · ${doc.edits!.length} earlier change(s)`}
              </p>
              {(doc.parseErrors?.length ?? 0) > 0 && (
                <ul className="error">
                  {doc.parseErrors!.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
              {(doc.warnings?.length ?? 0) > 0 && (
                <ul className="warning">
                  {doc.warnings!.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
              <form
                className="review-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void approve(false);
                }}
              >
                <label>
                  Vendor
                  <select
                    value={form.vendorId ?? ""}
                    onChange={(e) => set("vendorId", e.target.value)}
                    required
                  >
                    <option value="">Choose…</option>
                    {props.vendors.map((v) => (
                      <option key={v._id} value={v._id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Type
                  <select
                    value={form.docType ?? "invoice"}
                    onChange={(e) => set("docType", e.target.value)}
                  >
                    <option value="invoice">Invoice</option>
                    <option value="credit_note">Credit note</option>
                    <option value="statement">Statement</option>
                  </select>
                </label>
                {!statement && (
                  <>
                    <label>
                      Invoice number
                      <input
                        value={form.invoiceNo ?? ""}
                        onChange={(e) => set("invoiceNo", e.target.value)}
                        required
                      />
                    </label>
                    <label>
                      Invoice date
                      <input
                        type="date"
                        value={form.invoiceDate ?? ""}
                        onChange={(e) => set("invoiceDate", e.target.value)}
                        required
                      />
                    </label>
                    <label>
                      Due date
                      <input
                        type="date"
                        value={form.dueDate ?? ""}
                        onChange={(e) => set("dueDate", e.target.value)}
                      />
                    </label>
                    {MONEY.map((f) => (
                      <label key={f}>
                        {f === "taxable"
                          ? "Taxable ₹"
                          : f === "total"
                            ? "Total ₹"
                            : `${f.toUpperCase()} ₹`}
                        <input
                          inputMode="decimal"
                          value={form[f] ?? ""}
                          onChange={(e) => set(f, e.target.value)}
                          required={f === "total"}
                        />
                      </label>
                    ))}
                  </>
                )}
                {(confirm || statement) && (
                  <div className="confirm">
                    {confirm && <p className="warning">{confirm}</p>}
                    <label>
                      Note (why this is right)
                      <input value={note} onChange={(e) => setNote(e.target.value)} />
                    </label>
                  </div>
                )}
                <div className="actions">
                  {confirm || statement ? (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || note.trim().length < 3}
                      onClick={() => void approve(true)}
                    >
                      Approve anyway
                    </button>
                  ) : (
                    <button type="submit" className="primary" disabled={busy}>
                      Save and approve
                    </button>
                  )}
                  <button type="button" disabled={busy} onClick={() => void reparse()}>
                    Re-run parser
                  </button>
                  <button
                    type="button"
                    disabled={busy || !form.vendorId}
                    onClick={() => void assign()}
                  >
                    Assign vendor
                  </button>
                  <button type="button" onClick={props.onSkip}>
                    Skip
                  </button>
                </div>
              </form>
              <p role="status">{message}</p>
              <h3>Text found in the PDF</h3>
              {doc.textPreview.length ? (
                <pre className="text-preview">{doc.textPreview.join("\n")}</pre>
              ) : (
                <p className="note">No text layer: type the values from the PDF.</p>
              )}
              {doc.total !== null && (
                <p className="note">
                  Parsed total: {formatPaise(doc.total)} · date {formatDate(doc.invoiceDate)}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
