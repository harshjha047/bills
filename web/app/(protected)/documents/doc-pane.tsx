"use client";

import { useEffect, useState } from "react";
import { formatDate, formatPaise, statusLabel, typeLabel } from "@/lib/format";

interface LineItem {
  lsi: string;
  periodFrom: string | null;
  periodTo: string | null;
  bandwidth: string | null;
  currentCharge: number | null;
  cgst: number | null;
  sgst: number | null;
  igst: number | null;
  totalTax: number | null;
}
interface Doc {
  periodFrom?: string | null;
  periodTo?: string | null;
  openingBalance?: number | null;
  invoicedAmount?: number | null;
  amountPaid?: number | null;
  balanceDue?: number | null;
  manuallyVerified?: boolean;
  _id: string;
  originalName: string;
  vendor: string | null;
  docType: string | null;
  parseStatus: string;
  parseErrors?: string[];
  warnings?: string[];
  invoiceNo: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  taxable: number | null;
  cgst: number | null;
  sgst: number | null;
  igst: number | null;
  totalTax: number | null;
  total: number | null;
  customerGstin: string | null;
  vendorGstin: string | null;
  placeOfSupply: string | null;
  bankRef: string | null;
  lineItems?: LineItem[];
}

/** The PDF beside its extracted fields, warnings and line items. Render with key={id} so it resets per document. */
export default function DocPane({ id, onClose }: { id: string; onClose: () => void }) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/documents/${id}`, { signal: ctrl.signal })
      .then(async (r) => (r.ok ? setDoc(await r.json()) : setError(`HTTP ${r.status}`)))
      .catch((e: Error) => e.name !== "AbortError" && setError(e.message));
    return () => ctrl.abort();
  }, [id]);

  const statementFields: [string, React.ReactNode][] = doc
    ? [
        ["Vendor", doc.vendor ?? "—"],
        ["Type", typeLabel(doc.docType)],
        ["Period", `${formatDate(doc.periodFrom)} – ${formatDate(doc.periodTo)}`],
        ["Opening balance", formatPaise(doc.openingBalance)],
        ["Invoiced", formatPaise(doc.invoicedAmount)],
        ["Paid", formatPaise(doc.amountPaid)],
        ["Balance due", formatPaise(doc.balanceDue)],
        ["File", doc.originalName],
      ]
    : [];
  const fields: [string, React.ReactNode][] =
    doc?.docType === "statement"
      ? statementFields
      : doc
        ? [
            ["Vendor", doc.vendor ?? "—"],
            ["Type", typeLabel(doc.docType)],
            ["Bill no", doc.invoiceNo ?? "—"],
            ["Bill date", formatDate(doc.invoiceDate)],
            ["Pay by", formatDate(doc.dueDate)],
            ["Taxable", formatPaise(doc.taxable)],
            ["CGST", formatPaise(doc.cgst)],
            ["SGST/UTGST", formatPaise(doc.sgst)],
            ["IGST", formatPaise(doc.igst)],
            ["Total taxes", formatPaise(doc.totalTax)],
            ["Total", formatPaise(doc.total)],
            ["Customer GSTIN", doc.customerGstin ?? "—"],
            ["Vendor GSTIN", doc.vendorGstin ?? "—"],
            ["Place of supply", doc.placeOfSupply ?? "—"],
            ["Bank reference", doc.bankRef ?? "—"],
            ["File", doc.originalName],
          ]
        : [];

  return (
    <aside className="pane" aria-label="Document">
      <div className="pane-head">
        <strong>{doc?.invoiceNo ?? doc?.originalName ?? "Loading…"}</strong>
        <a href={`/api/documents/${id}/file`} target="_blank" rel="noreferrer">
          Open PDF
        </a>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="pane-body">
        <iframe src={`/api/documents/${id}/file`} title="Bill PDF" />
        <div className="fields">
          {error && <p className="error">{error}</p>}
          {doc && (
            <>
              <p className={`status-${doc.parseStatus}`}>
                Status: {statusLabel(doc.parseStatus)}
                {doc.manuallyVerified && " (corrected by hand)"}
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
              <dl>
                {fields.map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              {(doc.lineItems?.length ?? 0) > 0 && (
                <table className="lines">
                  <caption>Line items</caption>
                  <thead>
                    <tr>
                      <th>LSI</th>
                      <th>Period</th>
                      <th>Bandwidth</th>
                      <th className="num">Charge</th>
                      <th className="num">Tax</th>
                    </tr>
                  </thead>
                  <tbody>
                    {doc.lineItems!.map((li, i) => (
                      <tr key={`${li.lsi}-${i}`}>
                        <td>{li.lsi}</td>
                        <td>
                          {formatDate(li.periodFrom)} – {formatDate(li.periodTo)}
                        </td>
                        <td>{li.bandwidth ?? "—"}</td>
                        <td className="num">{formatPaise(li.currentCharge)}</td>
                        <td className="num">{formatPaise(li.totalTax)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
