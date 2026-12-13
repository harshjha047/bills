"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { formatDate, formatPaise, statusLabel, typeLabel } from "@/lib/format";
import DocPane from "./doc-pane";

interface Row {
  _id: string;
  vendor: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  taxable: number | null;
  total: number | null;
  docType: string | null;
  parseStatus: string;
  originalName: string;
}
interface Page {
  items: Row[];
  total: number;
  page: number;
  pages: number;
}
type SortKey =
  "vendor" | "invoiceNo" | "invoiceDate" | "taxable" | "total" | "docType" | "parseStatus";

const EMPTY = {
  vendorId: "",
  docType: "",
  parseStatus: "",
  dateFrom: "",
  dateTo: "",
  minTotal: "",
  maxTotal: "",
};
const COLUMNS: [SortKey, string, boolean][] = [
  ["vendor", "Vendor", false],
  ["invoiceNo", "Bill no", false],
  ["invoiceDate", "Date", false],
  ["taxable", "Taxable", true],
  ["total", "Total", true],
  ["docType", "Type", false],
  ["parseStatus", "Status", false],
];

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Submits a hidden form so the browser streams the ZIP straight to disk. */
function submitDownload(payload: object) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = "/api/documents/download";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "payload";
  input.value = JSON.stringify(payload);
  form.append(input);
  document.body.append(form);
  form.submit();
  form.remove();
}

export default function SearchScreen({ version }: { version: number }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [filters, setFilters] = useState(EMPTY);
  const [sort, setSort] = useState<SortKey>("invoiceDate");
  const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  // Each response is tagged with the query it answers; anything else means a search is in flight.
  const [result, setResult] = useState<{ key: string; data?: Page; error?: string } | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [allResults, setAllResults] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [vendors, setVendors] = useState<{ _id: string; name: string }[]>([]);
  const [parts, setParts] = useState<{ payload: object; count: number } | null>(null);

  // Typing in any box waits 300 ms before searching.
  const applied = useDebounced(
    useMemo(() => ({ q, ...filters }), [q, filters]),
    300,
  );

  // A new search starts on page 1 with nothing selected (state adjusted during render, not in an effect).
  const [prevApplied, setPrevApplied] = useState(applied);
  if (applied !== prevApplied) {
    setPrevApplied(applied);
    setPage(1);
    setSelected(new Set());
    setAllResults(false);
    setParts(null);
  }
  const key = JSON.stringify([applied, sort, order, page, version]);
  const loading = result?.key !== key;
  const data = result?.data ?? null;
  const searchError = result?.key === key ? result.error : undefined;

  useEffect(() => {
    fetch("/api/vendors")
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((j) => setVendors(j.items))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const params = new URLSearchParams({ sort, order, page: String(page), pageSize: "50" });
    for (const [k, v] of Object.entries(applied)) if (v.trim()) params.set(k, v.trim());
    fetch(`/api/documents?${params}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (res.status === 401) return router.replace("/login");
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
        setResult({ key, data: json });
      })
      .catch((e: Error) => {
        if (e.name !== "AbortError") setResult((r) => ({ key, data: r?.data, error: e.message }));
      });
    return () => ctrl.abort();
  }, [key, applied, sort, order, page, router]);

  const setFilter = (k: keyof typeof EMPTY, v: string) => setFilters((f) => ({ ...f, [k]: v }));
  const items = data?.items ?? [];
  const pageIds = items.map((r) => r._id);
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const count = allResults ? (data?.total ?? 0) : selected.size;

  function toggle(id: string) {
    setAllResults(false);
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }
  function togglePage() {
    setAllResults(false);
    setSelected((s) => {
      const n = new Set(s);
      for (const id of pageIds) {
        if (allOnPage) n.delete(id);
        else n.add(id);
      }
      return n;
    });
  }
  function sortBy(key: SortKey) {
    if (key === sort) setOrder((o) => (o === "asc" ? "desc" : "asc"));
    else {
      setSort(key);
      setOrder(key === "invoiceDate" || key === "total" || key === "taxable" ? "desc" : "asc");
    }
    setPage(1);
  }

  async function download() {
    setError("");
    const payload = allResults ? { filter: applied } : { ids: [...selected] };
    const res = await fetch("/api/documents/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, plan: true }),
    });
    const plan = await res.json();
    if (!res.ok) return setError(plan?.error?.message ?? `HTTP ${res.status}`);
    if (plan.parts <= 1) submitDownload({ ...payload, part: 1 });
    else setParts({ payload, count: plan.parts });
  }

  return (
    <section className={openId ? "search with-pane" : "search"}>
      <div className="search-main">
        <h1>Documents</h1>
        <div className="filters">
          <label className="q">
            <span className="visually-hidden">Search</span>
            <input
              type="search"
              placeholder="Bill number, file name or bank reference"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              autoFocus
            />
          </label>
          <label>
            Vendor
            <select
              value={filters.vendorId}
              onChange={(e) => setFilter("vendorId", e.target.value)}
            >
              <option value="">All</option>
              {vendors.map((v) => (
                <option key={v._id} value={v._id}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Type
            <select value={filters.docType} onChange={(e) => setFilter("docType", e.target.value)}>
              <option value="">All</option>
              <option value="invoice">Invoice</option>
              <option value="credit_note">Credit note</option>
              <option value="statement">Statement</option>
            </select>
          </label>
          <label>
            Status
            <select
              value={filters.parseStatus}
              onChange={(e) => setFilter("parseStatus", e.target.value)}
            >
              <option value="">All</option>
              <option value="ok">ok</option>
              <option value="needs_review">needs review</option>
              <option value="failed">failed</option>
              <option value="pending">pending</option>
            </select>
          </label>
          <label>
            From
            <input
              type="date"
              value={filters.dateFrom}
              onChange={(e) => setFilter("dateFrom", e.target.value)}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={filters.dateTo}
              onChange={(e) => setFilter("dateTo", e.target.value)}
            />
          </label>
          <label>
            Total from ₹
            <input
              inputMode="decimal"
              value={filters.minTotal}
              onChange={(e) => setFilter("minTotal", e.target.value)}
            />
          </label>
          <label>
            to ₹
            <input
              inputMode="decimal"
              value={filters.maxTotal}
              onChange={(e) => setFilter("maxTotal", e.target.value)}
            />
          </label>
          <button type="button" onClick={() => (setQ(""), setFilters(EMPTY))}>
            Clear
          </button>
        </div>

        <p className="error" role="alert">
          {searchError ?? error}
        </p>

        <div className="toolbar">
          <span aria-live="polite">
            {loading ? "Searching…" : `${data?.total ?? 0} results`}
            {count > 0 && ` · ${count} selected`}
          </span>
          {allOnPage && !allResults && (data?.total ?? 0) > pageIds.length && (
            <button type="button" onClick={() => setAllResults(true)}>
              Select all {data?.total} results
            </button>
          )}
          {count > 0 && (
            <>
              <button type="button" className="primary" onClick={() => void download()}>
                Download ZIP ({count})
              </button>
              <button type="button" onClick={() => (setSelected(new Set()), setAllResults(false))}>
                Clear selection
              </button>
            </>
          )}
        </div>
        {parts && (
          <p className="parts">
            {parts.count} ZIP files are needed:{" "}
            {Array.from({ length: parts.count }, (_, i) => (
              <button
                key={i}
                type="button"
                onClick={() => submitDownload({ ...parts.payload, part: i + 1 })}
              >
                Part {i + 1} of {parts.count}
              </button>
            ))}
          </p>
        )}

        <table className="results-table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Select all on this page"
                  checked={allOnPage || allResults}
                  onChange={togglePage}
                />
              </th>
              {COLUMNS.map(([key, label, num]) => (
                <th
                  key={key}
                  className={num ? "num" : undefined}
                  aria-sort={sort === key ? (order === "asc" ? "ascending" : "descending") : "none"}
                >
                  <button type="button" className="sort" onClick={() => sortBy(key)}>
                    {label}
                    {sort === key ? (order === "asc" ? " ▲" : " ▼") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr
                key={r._id}
                className={r._id === openId ? "open" : undefined}
                onClick={() => setOpenId(r._id)}
              >
                <td onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${r.invoiceNo ?? r.originalName}`}
                    checked={allResults || selected.has(r._id)}
                    onChange={() => toggle(r._id)}
                  />
                </td>
                <td>{r.vendor ?? "—"}</td>
                <td>
                  <button type="button" className="link" onClick={() => setOpenId(r._id)}>
                    {r.invoiceNo ?? r.originalName}
                  </button>
                </td>
                <td>{formatDate(r.invoiceDate)}</td>
                <td className="num">{formatPaise(r.taxable)}</td>
                <td className="num">{formatPaise(r.total)}</td>
                <td>{typeLabel(r.docType)}</td>
                <td className={`status-${r.parseStatus}`}>{statusLabel(r.parseStatus)}</td>
              </tr>
            ))}
            {!loading && items.length === 0 && (
              <tr>
                <td colSpan={8}>No documents match.</td>
              </tr>
            )}
          </tbody>
        </table>

        {data && data.pages > 1 && (
          <nav className="pager" aria-label="Pages">
            <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </button>
            <span>
              Page {data.page} of {data.pages}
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
      </div>
      {openId && <DocPane key={openId} id={openId} onClose={() => setOpenId(null)} />}
    </section>
  );
}
