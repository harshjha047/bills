"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import JobProgress from "./job-progress";

type Result =
  | { name: string; status: "stored"; id: string; parseStatus: string; parseErrors: string[] }
  | { name: string; status: "duplicate"; id: string }
  | { name: string; status: "job"; jobId: string }
  | { name: string; status: "rejected"; error: string };

// One file per request: the Next.js proxy buffers each request body in memory.
const PARALLEL = 3;
const isZip = (f: File) => /\.zip$/i.test(f.name) || f.type.includes("zip");

export default function UploadForm({
  maxUploadMb,
  maxZipMb,
  onChange,
}: {
  maxUploadMb: number;
  maxZipMb: number;
  onChange: () => void;
}) {
  const router = useRouter();
  const [results, setResults] = useState<Result[]>([]);
  const [jobIds, setJobIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");

  // Show imports still running from before (e.g. after a page reload or an API restart).
  useEffect(() => {
    fetch("/api/ingest-jobs")
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((j: { items: { _id: string; status: string; kind: string }[] }) =>
        setJobIds(j.items.filter((x) => x.status === "running").map((x) => x._id)),
      )
      .catch(() => undefined);
  }, []);

  async function uploadOne(file: File): Promise<Result | "unauthenticated"> {
    // The server enforces these too; checking here avoids sending a body the proxy would cut off.
    const limit = isZip(file) ? maxZipMb : maxUploadMb;
    if (file.size > limit * 1024 * 1024) {
      return { name: file.name, status: "rejected", error: `File exceeds ${limit} MB` };
    }
    const body = new FormData();
    body.append("files", file);
    try {
      const res = await fetch("/api/documents/upload", { method: "POST", body });
      if (res.status === 401) return "unauthenticated";
      const json = await res.json().catch(() => null);
      if (res.ok) return json.results[0] as Result;
      return {
        name: file.name,
        status: "rejected",
        error: json?.error?.message ?? `HTTP ${res.status}`,
      };
    } catch {
      return { name: file.name, status: "rejected", error: "Network error" };
    }
  }

  async function upload(files: File[]) {
    if (!files.length || busy) return;
    setBusy(true);
    setError("");
    const queue = [...files];
    let loggedOut = false;
    const worker = async () => {
      for (let file = queue.shift(); file && !loggedOut; file = queue.shift()) {
        const r = await uploadOne(file);
        if (r === "unauthenticated") loggedOut = true;
        else if (r.status === "job") setJobIds((prev) => [r.jobId, ...prev]);
        else setResults((prev) => [r, ...prev]);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    setBusy(false);
    onChange();
    if (loggedOut) {
      setError("Session expired. Log in again to continue.");
      router.replace("/login");
    }
  }

  return (
    <section>
      <label
        className={`dropzone${dragging ? " active" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void upload(Array.from(e.dataTransfer.files));
        }}
      >
        {busy ? "Uploading…" : "Drop PDF or ZIP files here, or click to choose"}
        <input
          className="visually-hidden"
          type="file"
          accept="application/pdf,.pdf,application/zip,.zip"
          multiple
          disabled={busy}
          onChange={(e) => {
            void upload(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      </label>
      <p className="error" role="alert">
        {error}
      </p>
      {jobIds.map((id) => (
        <JobProgress key={id} id={id} onDone={onChange} />
      ))}
      <ul className="results" aria-live="polite">
        {results.map((r, i) => (
          <li key={`${i}-${r.name}`}>
            <span className="name">{r.name}</span>
            <span className={r.status}>{r.status}</span>
            {r.status === "rejected" && <span>{r.error}</span>}
            {r.status === "stored" && (
              <span className={`status-${r.parseStatus}`}>
                {r.parseStatus.replace("_", " ")}
                {r.parseErrors.length > 0 && `: ${r.parseErrors.join("; ")}`}
              </span>
            )}
            {(r.status === "stored" || r.status === "duplicate") && (
              <a href={`/api/documents/${r.id}/file`} target="_blank" rel="noreferrer">
                View
              </a>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
