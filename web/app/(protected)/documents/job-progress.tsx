"use client";

import { useEffect, useState } from "react";

interface JobFile {
  name: string;
  status: string;
  parseStatus?: string;
  reasons?: string[];
}
interface Job {
  kind: "zip" | "reparse";
  source: string;
  status: "running" | "done" | "failed";
  total: number;
  error?: string;
  counts: Record<string, number>;
  files: JobFile[];
}

/** Polls an import job once a second until it ends, then lists every file that is not "ok". */
export default function JobProgress({ id, onDone }: { id: string; onDone: () => void }) {
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const res = await fetch(`/api/ingest-jobs/${id}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = (await res.json()) as Job;
        if (stop) return;
        setJob(j);
        setError("");
        if (j.status !== "running") return onDone();
      } catch (e) {
        setError(`Cannot read progress (${(e as Error).message}); retrying…`);
      }
      if (!stop) timer = setTimeout(poll, 1000);
    }
    void poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [id, onDone]);

  if (!job) return <p>{error || "Loading import…"}</p>;
  const c = job.counts;
  const done = job.total - job.files.filter((f) => f.status === "pending").length;
  const problems = job.files.filter(
    (f) =>
      f.status === "rejected" ||
      ((f.status === "stored" || f.status === "reparsed") && f.parseStatus !== "ok"),
  );

  return (
    <div className="card job">
      <strong>
        {job.kind === "zip" ? `Import of ${job.source}` : "Re-parse"}:{" "}
        {job.status === "running" ? "running" : job.status}
      </strong>
      <progress value={done} max={job.total} aria-label="Import progress" />
      <p>
        {done} of {job.total} files · {c.stored} stored · {c.duplicate} duplicate · {c.rejected}{" "}
        rejected · {c.ok} ok · {c.needs_review} need review · {c.failed} failed
      </p>
      {job.error && (
        <p className="error">Stopped: {job.error}. It resumes when the API restarts.</p>
      )}
      {error && <p className="error">{error}</p>}
      {job.status !== "running" && problems.length > 0 && (
        <details open>
          <summary>{problems.length} files need attention</summary>
          <ul className="problems">
            {problems.map((f) => (
              <li key={f.name}>
                <span className="name">{f.name}</span>{" "}
                <span className={f.status === "rejected" ? "rejected" : `status-${f.parseStatus}`}>
                  {f.status === "rejected" ? "rejected" : f.parseStatus?.replace("_", " ")}
                </span>
                : {(f.reasons ?? []).join("; ")}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
