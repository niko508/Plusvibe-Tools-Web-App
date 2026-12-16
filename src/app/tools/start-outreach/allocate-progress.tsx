"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { listStartOutreachJobs } from "@/lib/api-client";
import { formatNumber } from "@/lib/format";
import { Spinner } from "@/components/ui";
import { STEP_LABELS, type StartOutreachJob } from "@/lib/jobs/start-outreach-types";

// How a split is getting on, client by client.
//
// The runs themselves are ordinary Start Outreach runs on the server: they go
// one after another whether or not this page is open. All this does is watch
// them. Which runs belong to the last split is remembered in the browser, so
// closing the tab and coming back shows the same progress, not an empty panel.

const POLL_MS = 2500;
const STORE_KEY = "pv_allocate_split";

/** One client's part of a split, as it was queued. */
export interface SplitRun {
  destWorkspaceId: string;
  name: string;
  inboxes: number;
  /** Missing when the run could not be started. */
  jobId?: string;
  error?: string;
}

export interface Split {
  at: number;
  runs: SplitRun[];
}

export function loadSplit(): Split | null {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as Split | null;
    return raw && Array.isArray(raw.runs) && raw.runs.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function saveSplit(split: Split | null) {
  try {
    if (split) localStorage.setItem(STORE_KEY, JSON.stringify(split));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    // the progress still shows for this sitting
  }
}

type RunState = "waiting" | "running" | "done" | "stopped" | "failed" | "gone";

const STATE_META: Record<RunState, { label: string; className: string }> = {
  waiting: { label: "Waiting", className: "bg-muted text-muted-foreground" },
  running: { label: "Running", className: "bg-accent/10 text-accent" },
  done: { label: "Done", className: "bg-success/10 text-success" },
  stopped: { label: "Stopped", className: "bg-warning/10 text-warning" },
  failed: { label: "Failed", className: "bg-danger/10 text-danger" },
  gone: { label: "Cleared", className: "bg-muted text-muted-foreground" },
};

/** Where one run stands: its state, how far through it is (0–1), and a line. */
export function runProgress(run: SplitRun, job: StartOutreachJob | undefined): { state: RunState; fraction: number; note: string } {
  if (!run.jobId) return { state: "failed", fraction: 1, note: `Not started — ${run.error ?? "could not start this run"}` };
  if (!job) return { state: "gone", fraction: 1, note: "This run is no longer on the list." };
  const steps = job.steps;
  const finished = steps.filter((s) => s.state !== "pending" && s.state !== "running").length;
  const current = steps.find((s) => s.state === "running");
  // A step part-way through counts for the part done, so the bar moves during the long ones.
  const part = current && current.total > 0 ? Math.min(1, current.done / current.total) : 0;
  const fraction = steps.length > 0 ? Math.min(1, (finished + part) / steps.length) : 0;
  switch (job.status) {
    case "queued":
      return { state: "waiting", fraction: 0, note: "Waiting for the run ahead of it" };
    case "running":
      return {
        state: "running",
        fraction,
        note: current
          ? `${STEP_LABELS[current.key]}${current.total > 0 ? ` · ${formatNumber(current.done)} of ${formatNumber(current.total)}` : ""}`
          : "Starting…",
      };
    case "done": {
      const problems = job.notMoved.length + job.errors.length;
      return {
        state: "done",
        fraction: 1,
        note:
          job.notMoved.length > 0
            ? `${formatNumber(job.notMoved.length)} inbox${job.notMoved.length === 1 ? "" : "es"} did not arrive — see the run below`
            : problems > 0
              ? "Finished with notes — see the run below"
              : "Moved and set up",
      };
    }
    case "error":
      return { state: "failed", fraction, note: job.errors[0] ?? "The run failed — see the run below" };
    default:
      return { state: "stopped", fraction, note: job.status === "aborted" ? "Stopped by hand" : "Interrupted by a restart — see the run below" };
  }
}

export function AllocateProgress({ split, onDismiss }: { split: Split; onDismiss: () => void }) {
  const [jobs, setJobs] = useState<Map<string, StartOutreachJob> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await listStartOutreachJobs();
      setJobs(new Map((res.jobs ?? []).map((j) => [j.id, j])));
    } catch {
      // a failed poll is not worth a banner; the next one will do
    }
  }, []);

  const rows = useMemo(
    () => split.runs.map((run) => ({ run, ...runProgress(run, run.jobId ? jobs?.get(run.jobId) : undefined) })),
    [split, jobs]
  );
  const live = jobs === null || rows.some((r) => r.state === "waiting" || r.state === "running");

  useEffect(() => {
    void refresh();
  }, [refresh, split]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [live, refresh]);

  const total = rows.length;
  const done = rows.filter((r) => r.state === "done").length;
  const trouble = rows.filter((r) => r.state === "failed" || r.state === "stopped").length;
  const inboxesAll = rows.reduce((n, r) => n + r.run.inboxes, 0);
  const inboxesDone = rows.filter((r) => r.state === "done").reduce((n, r) => n + r.run.inboxes, 0);
  const pct = total > 0 ? Math.round((rows.reduce((n, r) => n + r.fraction, 0) / total) * 100) : 0;

  return (
    <div className="space-y-3 rounded-xl border border-border p-3 sm:p-4" data-allocate-progress>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          {live && jobs !== null && <Spinner size={12} />}
          {jobs === null
            ? "Reading the runs…"
            : live
              ? `Moving: ${formatNumber(done)} of ${formatNumber(total)} clients done`
              : trouble > 0
                ? `Finished: ${formatNumber(done)} of ${formatNumber(total)} clients done, ${formatNumber(trouble)} need a look`
                : `Finished: all ${formatNumber(total)} clients done`}
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {formatNumber(inboxesDone)} of {formatNumber(inboxesAll)} inboxes
          </span>
          {!live && (
            <button type="button" className="pv-btn-ghost px-2 py-1 text-xs" onClick={onDismiss} data-allocate-dismiss>
              Hide
            </button>
          )}
        </div>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full rounded-full transition-all duration-300 ${!live && trouble > 0 ? "bg-warning" : "bg-accent"}`}
          style={{ width: `${pct}%` }}
        />
      </div>

      {live && (
        <p className="text-xs text-muted-foreground">
          The runs go one after another on the server. You can close this tab — they keep going, and this progress is
          here when you come back. Started {new Date(split.at).toLocaleString()}.
        </p>
      )}

      {jobs !== null && (
        <ul className="divide-y divide-border text-sm">
          {rows.map((r) => {
            const meta = STATE_META[r.state];
            return (
              <li key={r.run.destWorkspaceId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5" data-allocate-run-row={r.state}>
                <span className={`w-[4.75rem] shrink-0 rounded-full px-2 py-0.5 text-center text-[11px] font-medium ${meta.className}`}>
                  {meta.label}
                </span>
                <span className="min-w-0 flex-1 truncate font-medium" title={r.run.name}>
                  {r.run.name}
                </span>
                <span className={`text-xs ${r.state === "failed" ? "text-danger" : "text-muted-foreground"}`}>{r.note}</span>
                <span className="w-24 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                  {formatNumber(r.run.inboxes)} inboxes
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The last split's progress on its own, for the page before anything has been
 * fetched — which is how it looks on coming back to a closed tab.
 */
export function LastSplitCard() {
  const [split, setSplit] = useState<Split | null>(null);
  useEffect(() => setSplit(loadSplit()), []);
  if (!split) return null;
  return (
    <div className="pv-card space-y-3 p-4 sm:p-5" data-last-split>
      <h2 className="text-sm font-semibold">Last split between clients</h2>
      <AllocateProgress
        split={split}
        onDismiss={() => {
          setSplit(null);
          saveSplit(null);
        }}
      />
    </div>
  );
}
