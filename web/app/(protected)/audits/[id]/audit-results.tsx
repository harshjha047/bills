"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  STATUSES,
  STATUS_LABELS,
  tone,
  type AuditRow,
  type AuditRun,
  type Status,
} from "@/lib/audit";
import { formatDate, formatPaise, typeLabel } from "@/lib/format";

interface Page {
  items: AuditRow[];
  total: number;
  page: number;
  pages: number;
}

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const Badge = ({ status }: { status: Status }) => (
  <span className={`badge ${tone(status)}`}>{STATUS_LABELS[status]}</span>
);

export default function AuditResults({ id }: { id: string }) {
  const [run, setRun] = useState<AuditRun | null>(null);
  const [runError, setRunError] = useState("");
  const [tab, setTab] = useState<"rows" | "extra">("rows");
  const [status, setStatus] = useState<Status | "">("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<{ key: string; data?: Page; error?: string } | null>(null);
  const [open, setOpen] = useState<AuditRow | null>(null);
  const query = useDebounced(q, 300);

  // Poll the run until it is no longer running.
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const res = await fetch(`/api/audits/${id}`);
        const j = await res.json();
        if (!res.ok) throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
        if (stop) return;
        setRun(j);
        if (j.status === "running") timer = setTimeout(poll, 1000);
      } catch (e) {
        if (!stop) setRunError((e as Error).message);
      }
    }
    void poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [id]);

  // A new filter or search starts on page 1 (adjusted during render, not in an effect).
  const filterKey = `${tab}|${status}|${query}`;
  const [prevFilter, setPrevFilter] = useState(filterKey);
  if (filterKey !== prevFilter) {
    setPrevFilter(filterKey);
    setPage(1);
  }
  const done = run?.status === "done";
  const key = JSON.stringify([filterKey, page, done]);
  const loading = done && result?.key !== key;
  const data = result?.data;

  useEffect(() => {
    if (!done) return;
    const ctrl = new AbortController();
    const params = new URLSearchParams({ page: String(page), pageSize: "50" });
    const s = tab === "extra" ? "extra_on_file" : status;
    if (s) params.set("status", s);
    if (query.trim()) params.set("q", query.trim());
    fetch(`/api/audits/${id}/rows?${params}`, { signal: ctrl.signal })
      .then(async (res) => {
        const j = await res.json();
        if (!res.ok) throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
        setResult({ key, data: j });
      })
      .catch((e: Error) => e.name !== "AbortError" && setResult({ key, error: e.message }));
    return () => ctrl.abort();
  }, [id, key, done, tab, status, query, page]);

  const counts = useMemo(() => run?.counts ?? {}, [run]);
  const audited = run?.progress.total ?? 0;

  if (runError) return <p className="error">{runError}</p>;
  if (!run) return <p>Loading…</p>;

  return (
    <section className={open ? "search with-pane" : "search"}>
      <div className="search-main">
        <p>
          <Link href="/audits">← All audits</Link>
        </p>
        <h1>Audit of {run.file.originalName}</h1>
        <p>
          Sheet “{run.sheetName}”{run.mapping.name && <> · mapping “{run.mapping.name}”</>}
          {run.mapping.fixedVendorName && (
            <> · vendor {run.mapping.fixedVendorName} for every row</>
          )}
          {run.dateRange && (
            <>
              {" "}
              · invoices {formatDate(run.dateRange.from)} to {formatDate(run.dateRange.to)}
            </>
          )}
          {run.durationMs !== undefined && <> · took {(run.durationMs / 1000).toFixed(1)} s</>}
        </p>

        {run.status === "running" && (
          <div className="card job">
            <strong>Auditing…</strong>
            <progress
              value={run.progress.done}
              max={run.progress.total || 1}
              aria-label="Audit progress"
            />
            <p>
              {run.progress.done} of {run.progress.total} rows
            </p>
          </div>
        )}
        {run.status === "failed" && <p className="error">The audit failed: {run.error}</p>}

        {done && (
          <>
            <div className="toolbar">
              <a className="button primary" href={`/api/audits/${id}/report`}>
                Download report
              </a>
              <span>
                {audited} rows audited
                {(run.skipped?.length ?? 0) > 0 && (
                  <>
                    {" "}
                    · {run.skipped!.length} skipped (
                    {run
                      .skipped!.map((s) => `row ${s.rowNo}: ${s.reason.toLowerCase()}`)
                      .join(", ")}
                    )
                  </>
                )}
              </span>
            </div>

            {(run.vendorsNotInSheet?.length ?? 0) > 0 && (
              <details className="card vns" open>
                <summary>
                  <strong>
                    Vendors on file but not in the sheet ({run.vendorsNotInSheet!.length})
                  </strong>
                </summary>
                <p className="note">
                  Bills dated within the sheet’s invoice dates, from vendors with no row in it.
                </p>
                <table className="lines">
                  <thead>
                    <tr>
                      <th>Vendor</th>
                      <th className="num">Bills</th>
                      <th className="num">Total value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {run.vendorsNotInSheet!.map((v) => (
                      <tr key={v.vendorId}>
                        <td>{v.name}</td>
                        <td className="num">{v.bills}</td>
                        <td className="num">{formatPaise(v.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}

            <div className="cards" role="group" aria-label="Filter by status">
              <button
                type="button"
                className={`stat ${tab === "rows" && !status ? "active" : ""}`}
                onClick={() => (setTab("rows"), setStatus(""))}
              >
                <strong>{audited}</strong> All rows
              </button>
              {STATUSES.filter((s) => counts[s]).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`stat ${tone(s)} ${tab === "rows" && status === s ? "active" : ""}`}
                  aria-pressed={tab === "rows" && status === s}
                  onClick={() => (setTab("rows"), setStatus(s))}
                >
                  <strong>{counts[s]}</strong> {STATUS_LABELS[s]}
                </button>
              ))}
            </div>

            <div className="tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "rows"}
                onClick={() => setTab("rows")}
              >
                Rows
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "extra"}
                onClick={() => setTab("extra")}
              >
                Extra on file ({counts.extra_on_file ?? 0})
              </button>
              <label className="q">
                <span className="visually-hidden">Search invoice number</span>
                <input
                  type="search"
                  placeholder="Invoice number"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              </label>
            </div>
            {tab === "extra" && (
              <p className="note">
                Bills on file for the sheet’s vendors, dated within the sheet’s invoice dates, that
                no row lists.
              </p>
            )}

            <p className="error" role="alert">
              {result?.key === key ? result.error : ""}
            </p>
            <table className="results-table">
              <thead>
                {tab === "rows" ? (
                  <tr>
                    <th className="num">Row</th>
                    <th>Vendor</th>
                    <th>Invoice no</th>
                    <th>Date</th>
                    <th className="num">Taxable</th>
                    <th className="num">Total</th>
                    <th>Status</th>
                    <th>Issues</th>
                  </tr>
                ) : (
                  <tr>
                    <th>Vendor</th>
                    <th>Invoice no</th>
                    <th>Date</th>
                    <th>Type</th>
                    <th className="num">Taxable</th>
                    <th className="num">Total</th>
                    <th>File</th>
                  </tr>
                )}
              </thead>
              <tbody>
                {(data?.items ?? []).map((r) =>
                  tab === "rows" ? (
                    <tr
                      key={r._id}
                      className={open?._id === r._id ? "open" : undefined}
                      onClick={() => setOpen(r)}
                    >
                      <td className="num">{r.rowNo}</td>
                      <td>{r.vendorName ?? "—"}</td>
                      <td>
                        <button type="button" className="link" onClick={() => setOpen(r)}>
                          {r.invoiceNo ?? "(blank)"}
                        </button>
                      </td>
                      <td>{formatDate(r.sheet?.invoiceDate)}</td>
                      <td className="num">{formatPaise(r.sheet?.taxable)}</td>
                      <td className="num">{formatPaise(r.sheet?.total)}</td>
                      <td>
                        <Badge status={r.status} />
                      </td>
                      <td>
                        <ul className="issues">
                          {r.issues.map((i, n) => (
                            <li key={n}>{i.message}</li>
                          ))}
                        </ul>
                      </td>
                    </tr>
                  ) : (
                    <tr
                      key={r._id}
                      className={open?._id === r._id ? "open" : undefined}
                      onClick={() => setOpen(r)}
                    >
                      <td>{r.vendorName}</td>
                      <td>
                        <button type="button" className="link" onClick={() => setOpen(r)}>
                          {r.invoiceNo}
                        </button>
                      </td>
                      <td>{formatDate(r.pdf?.invoiceDate)}</td>
                      <td>{typeLabel(r.pdf?.docType)}</td>
                      <td className="num">{formatPaise(r.pdf?.taxable)}</td>
                      <td className="num">{formatPaise(r.pdf?.total)}</td>
                      <td>{r.pdf?.originalName}</td>
                    </tr>
                  ),
                )}
                {!loading && data?.items.length === 0 && (
                  <tr>
                    <td colSpan={8}>Nothing here.</td>
                  </tr>
                )}
              </tbody>
            </table>
            {loading && <p>Loading…</p>}
            {data && data.pages > 1 && (
              <nav className="pager" aria-label="Pages">
                <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  Previous
                </button>
                <span>
                  Page {data.page} of {data.pages} · {data.total} rows
                </span>
                <button
                  type="button"
                  disabled={page >= data.pages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </button>
              </nav>
            )}
          </>
        )}
      </div>
      {open && <RowPane key={open._id} row={open} onClose={() => setOpen(null)} />}
    </section>
  );
}

const COMPARE = [
  ["taxable", "Taxable"],
  ["cgst", "CGST"],
  ["sgst", "SGST"],
  ["igst", "IGST"],
  ["total", "Total"],
] as const;

/** The matched PDF beside the sheet values and the PDF values. */
function RowPane({ row, onClose }: { row: AuditRow; onClose: () => void }) {
  const s = row.sheet;
  const p = row.pdf;
  return (
    <aside className="pane" aria-label="Row details">
      <div className="pane-head">
        <strong>
          {row.rowNo ? `Row ${row.rowNo}` : "On file only"}:{" "}
          {row.invoiceNo ?? "(no invoice number)"}
        </strong>
        {p && (
          <a href={`/api/documents/${p.documentId}/file`} target="_blank" rel="noreferrer">
            Open PDF
          </a>
        )}
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      <div className={p ? "pane-body" : "pane-body no-pdf"}>
        {p && <iframe src={`/api/documents/${p.documentId}/file`} title="Matched bill PDF" />}
        <div className="fields">
          <p>
            <Badge status={row.status} /> {row.vendorName}
          </p>
          {row.issues.length > 0 && (
            <ul className={row.status === "found" ? "warning" : "issues"}>
              {row.issues.map((i, n) => (
                <li key={n}>{i.message}</li>
              ))}
            </ul>
          )}
          {!p && row.status !== "extra_on_file" && (
            <p className="note">No PDF was matched to this row.</p>
          )}
          <table className="lines">
            <thead>
              <tr>
                <th></th>
                <th className="num">Sheet</th>
                <th className="num">PDF</th>
                <th className="num">Difference</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Invoice date</td>
                <td className="num">{s ? formatDate(s.invoiceDate) : "—"}</td>
                <td className="num">{p ? formatDate(p.invoiceDate) : "—"}</td>
                <td className="num">
                  {s?.invoiceDate && p?.invoiceDate && s.invoiceDate !== p.invoiceDate
                    ? "differs"
                    : ""}
                </td>
              </tr>
              {COMPARE.map(([f, label]) => {
                const sv = s?.[f] ?? null;
                const pv = p?.[f] ?? null;
                const diff = sv !== null && pv !== null && sv !== pv ? pv - sv : null;
                // Red only when the audit flagged it; smaller differences are within the tolerance.
                const flagged = row.issues.some(
                  (i) => i.code === "amount_mismatch" && i.field === f,
                );
                return (
                  <tr key={f}>
                    <td>{label}</td>
                    <td className="num">{s ? formatPaise(sv) : "—"}</td>
                    <td className="num">{p ? formatPaise(pv) : "—"}</td>
                    <td className={flagged ? "num tone-bad-text" : "num"}>
                      {diff ? formatPaise(diff) : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {s && (
            <dl>
              <div>
                <dt>TDS</dt>
                <dd>{formatPaise(s.tds)}</dd>
              </div>
              <div>
                <dt>Total paid</dt>
                <dd>{formatPaise(s.totalPaid)}</dd>
              </div>
              <div>
                <dt>Bank reference</dt>
                <dd>{s.bankRef ?? "—"}</dd>
              </div>
              <div>
                <dt>Bank date</dt>
                <dd>{formatDate(s.bankDate)}</dd>
              </div>
              <div>
                <dt>Bank amount</dt>
                <dd>{formatPaise(s.bankAmount)}</dd>
              </div>
              {p && (
                <div>
                  <dt>Matched file</dt>
                  <dd>{p.originalName}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      </div>
    </aside>
  );
}
