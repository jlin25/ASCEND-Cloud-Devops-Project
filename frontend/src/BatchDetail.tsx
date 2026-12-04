import { useEffect, useState } from "react";
import { api } from "./api";
import { basename, groupStatus, LABELS, mediaKind, parseUtc, type Job, type JobGroup } from "./jobs";

function BatchResult({ job }: { job: Job }) {
  const [files, setFiles] = useState<{ input_url: string; output_url: string | null } | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    api.getTaskFiles(job.id).then((result) => {
      if (!cancelled) { setFiles(result); setError(false); }
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [job.id, job.status, attempt]);

  const resultUrl = job.status === "done" ? files?.output_url : null;
  const kind = job.output_key ? mediaKind(job.output_key) : null;
  return (
    <article className="batch-result">
      <div className="card-head">
        <div className="batch-file-heading">
          <h2 title={basename(job.input_key)}>{basename(job.input_key)}</h2>
          <p className="muted">{LABELS[job.job_type] ?? job.job_type}</p>
        </div>
        <span className={`badge ${job.status}`}>{job.status === "done" ? "Completed" : job.status}</span>
      </div>
      <div className="preview-box">
        {resultUrl && kind === "image" ? <a href={resultUrl} target="_blank" rel="noopener noreferrer"><img src={resultUrl} loading="lazy" alt={`Processed ${basename(job.input_key)}`} /></a>
          : resultUrl && kind === "video" ? <video src={resultUrl} controls preload="metadata" />
          : <p className={job.status === "failed" ? "error" : "muted"}>{job.status === "failed" ? "This operation failed. Other results are still available." : job.status === "done" ? (error ? "Could not load the result link." : resultUrl ? "Result ready to download." : "Loading result…") : "The result will appear here when processing finishes."}</p>}
      </div>
      <div className="batch-result-actions">
        {resultUrl && <a className="primary button-link" href={resultUrl} target="_blank" rel="noopener noreferrer" aria-label={`Download ${LABELS[job.job_type]} result for ${basename(job.input_key)}`}>Download result</a>}
        {files?.input_url && <a className="link" href={files.input_url} target="_blank" rel="noopener noreferrer">View original</a>}
        {error && <button className="link" onClick={() => setAttempt((value) => value + 1)}>Retry loading links</button>}
      </div>
    </article>
  );
}

export default function BatchDetail({ group }: { group: JobGroup }) {
  const done = group.jobs.filter((job) => job.status === "done").length;
  const failed = group.jobs.filter((job) => job.status === "failed").length;
  const active = group.jobs.length - done - failed;
  const status = groupStatus(group.jobs);
  const label = status === "done" ? "Completed" : active === 0 ? "Finished with errors" : status === "retrying" ? "Retrying" : status === "pending" ? "Queued" : "Processing";
  const fileCount = new Set(group.jobs.map((job) => job.input_key)).size;
  const jobs = [...group.jobs].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));

  return (
    <>
      <header className="page-heading">
        <span className="eyebrow">Workspace / Batch results</span>
        <h1 className="page-title">{group.name}</h1>
        <p className="muted">{fileCount} file{fileCount === 1 ? "" : "s"} · {jobs.length} operation{jobs.length === 1 ? "" : "s"} · {parseUtc(group.created_at).toLocaleString()}</p>
      </header>
      <section className="batch-summary" aria-label="Batch progress">
        <div className="card-head" aria-live="polite">
          <strong>{done} of {jobs.length} completed</strong>
          <span className={`badge ${status}`}>{label}</span>
        </div>
        <progress max={jobs.length} value={done + failed} aria-label="Finished operations" />
        <p className="muted">{active > 0 ? `${active} still processing or queued. Results update automatically.` : failed ? "Processing has finished. Download the successful results below." : "All results are ready. Preview and download them below."}{failed > 0 && ` ${failed} operation${failed === 1 ? "" : "s"} failed.`}</p>
      </section>
      <div className="batch-results">
        {jobs.map((job) => <BatchResult key={job.id} job={job} />)}
      </div>
    </>
  );
}
