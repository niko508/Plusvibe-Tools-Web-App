"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import {
  ApiClientError,
  cancelOutreachSwitch,
  clearFinishedOutreachSwitches,
  deleteOutreachSwitch,
  listOutreachSwitches,
  runOutreachSwitchNow,
} from "@/lib/api-client";
import type { ScheduledSwitch, SwitchStatus } from "@/lib/jobs/outreach-schedule-types";
import { CATEGORY_LABELS } from "@/lib/start-outreach/categories";
import { daysUntil, describeDue } from "@/lib/start-outreach/schedule";
import { formatNumber } from "@/lib/format";
import { changeInWords, limitChange, switchChanges } from "@/lib/start-outreach/switch-changes";
import { EmptyState, Spinner } from "@/components/ui";
import { AlertIcon, ClockIcon, RefreshIcon } from "@/components/icons";

// Every booked week 2 switch: which workspace, when it lands, what kinds of
// inbox it covers and how many.
//
// A switch runs on the server at six in the morning whether or not anyone is
// here, so this is the only place it can be seen before it happens — which is
// why it says what it will do rather than only that something is scheduled.

const POLL_MS = 30_000;

const STATUS_META: Record<SwitchStatus, { label: string; className: string }> = {
  scheduled: { label: "Scheduled", className: "bg-accent/10 text-accent" },
  running: { label: "Switching", className: "bg-accent/10 text-accent" },
  done: { label: "Done", className: "bg-success/10 text-success" },
  error: { label: "Finished with problems", className: "bg-warning/10 text-warning" },
  cancelled: { label: "Cancelled", className: "bg-muted text-muted-foreground" },
};

export function ScheduledPanel({ onCount }: { onCount?: (waiting: number) => void }) {
  const [rows, setRows] = useState<ScheduledSwitch[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** The switch whose every field is shown, from → to. */
  const [openId, setOpenId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const { switches } = await listOutreachSwitches();
      setRows(switches);
      setNow(Date.now());
      setLoaded(true);
    } catch {
      // a failed poll is not worth a banner
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiClientError || err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  };

  const pending = rows.filter((r) => r.status === "scheduled" || r.status === "running");
  const finished = rows.filter((r) => r.status === "done" || r.status === "error" || r.status === "cancelled");

  function clearFinished() {
    const problems = finished.filter((r) => r.status === "error").length;
    const ask =
      `Remove ${finished.length === 1 ? "the finished switch" : `all ${finished.length} finished switches`} from this list?` +
      (problems > 0 ? `\n\n${problems} of them finished with problems — their notes go too.` : "") +
      "\n\nWaiting ones stay. Nothing in Plusvibe changes.";
    if (!window.confirm(ask)) return;
    void act("__clear", () => clearFinishedOutreachSwitches());
  }
  // The tab badge lives on the other side of the page, so the count it shows
  // comes from here — the one place that knows it.
  useEffect(() => {
    onCount?.(pending.length);
  }, [pending.length, onCount]);

  return (
    <div className="pv-card space-y-3 p-4 sm:p-5" data-scheduled>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Every batch books one of these when it runs. They land whether or not this tab is open.
        </p>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>
            {pending.length === 0
              ? "Nothing waiting"
              : `${formatNumber(pending.length)} waiting · ${formatNumber(
                  pending.reduce((n, r) => n + r.totalInboxes, 0)
                )} inboxes`}
          </span>
          {finished.length > 0 && (
            <button type="button" className="pv-btn-ghost text-xs" disabled={busy === "__clear"} onClick={clearFinished} data-clear-finished>
              {busy === "__clear" ? <Spinner size={12} /> : null}
              Remove finished ({formatNumber(finished.length)})
            </button>
          )}
          <button type="button" className="pv-btn-ghost text-xs" onClick={() => void refresh()} data-refresh-scheduled>
            <RefreshIcon size={13} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <p className="flex gap-1.5 text-xs text-danger">
          <AlertIcon size={13} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}

      {!loaded ? (
        <div className="h-20 animate-pulse rounded-xl bg-muted" />
      ) : rows.length === 0 ? (
        <EmptyState icon={<ClockIcon />} title="No week 2 switches booked">
          A batch books one when it runs. It lands seven days later, early morning, whether or not this tab is open.
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full min-w-[860px] text-sm">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Workspace</th>
                <th className="px-3 py-2 text-left font-medium">Switches on</th>
                <th className="px-3 py-2 text-left font-medium">Kinds of inbox</th>
                <th className="px-3 py-2 text-left font-medium">Campaign emails a day</th>
                <th className="px-3 py-2 text-right font-medium">Inboxes</th>
                <th className="px-3 py-2 text-right font-medium">State</th>
                <th className="px-3 py-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((r) => {
                const meta = STATUS_META[r.status];
                const changes = r.categories.map((c) => ({ c, list: switchChanges(c.fromRows, c.settings) }));
                const isOpen = openId === r.id;
                const waiting = r.status === "scheduled";
                const switched = r.categories.reduce((n, c) => n + (c.updated ?? 0), 0);
                return (
                  <Fragment key={r.id}>
                  <tr className="hover:bg-muted/40" data-switch={r.id}>
                    <td className="px-3 py-2">
                      <div className="truncate font-medium" title={r.workspaceName}>
                        {r.workspaceName}
                      </div>
                      {r.errors.length > 0 && (
                        <div className="text-[11px] text-warning">{r.errors[0]}</div>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="text-xs">{describeDue(r.dueAt)}</div>
                      {waiting && (
                        <div className="text-[11px] text-muted-foreground">
                          {(() => {
                            const d = daysUntil(r.dueAt, now);
                            return d === 0 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`;
                          })()}
                        </div>
                      )}
                      {r.ranAt && (
                        <div className="text-[11px] text-muted-foreground">
                          ran {new Date(r.ranAt).toLocaleString()}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1">
                        {r.categories.map((c) => (
                          <span key={c.category} className="pv-chip text-[11px]">
                            {CATEGORY_LABELS[c.category]}
                            <span className="ml-1 font-medium">{formatNumber(c.emails.length)}</span>
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-3 py-2" data-switch-limit>
                      <div className="space-y-0.5">
                        {changes.map(({ c, list }) => {
                          const l = limitChange(list);
                          return (
                            <div key={c.category} className="whitespace-nowrap text-xs">
                              {r.categories.length > 1 && (
                                <span className="text-muted-foreground">{CATEGORY_LABELS[c.category]}: </span>
                              )}
                              {l ? (
                                <span className={`tabular-nums font-medium ${l.changed ? "" : "text-muted-foreground"}`}>
                                  {changeInWords(l, true)}
                                  {!l.changed && " (no change)"}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">not changed</span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        className="mt-0.5 text-[11px] text-accent hover:underline"
                        onClick={() => setOpenId(isOpen ? null : r.id)}
                        aria-expanded={isOpen}
                        data-switch-details
                      >
                        {isOpen ? "Hide details" : "All settings"}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatNumber(r.totalInboxes)}
                      {!waiting && r.status !== "cancelled" && (
                        <div className="text-[11px] text-muted-foreground">{formatNumber(switched)} switched</div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${meta.className}`}>
                        {r.status === "running" && <Spinner size={10} />} {meta.label}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="flex justify-end gap-1.5">
                        {waiting && (
                          <>
                            <button
                              type="button"
                              className="pv-btn-ghost text-[11px]"
                              disabled={busy === r.id}
                              onClick={() => void act(r.id, () => runOutreachSwitchNow(r.id))}
                              data-run-now
                              title="Apply week 2 now instead of waiting for its morning"
                            >
                              Switch now
                            </button>
                            <button
                              type="button"
                              className="pv-btn-ghost text-[11px]"
                              disabled={busy === r.id}
                              onClick={() => void act(r.id, () => cancelOutreachSwitch(r.id))}
                              data-cancel-switch
                            >
                              Cancel
                            </button>
                          </>
                        )}
                        {!waiting && r.status !== "running" && (
                          <button
                            type="button"
                            className="pv-btn-ghost text-[11px]"
                            disabled={busy === r.id}
                            onClick={() => void act(r.id, () => deleteOutreachSwitch(r.id))}
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="bg-muted/30" data-switch-detail-row={r.id}>
                      <td colSpan={7} className="px-3 py-3">
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {changes.map(({ c, list }) => (
                            <div key={c.category} className="rounded-lg border border-border bg-background/50 p-2.5">
                              <div className="mb-1.5 text-xs font-medium">
                                {CATEGORY_LABELS[c.category]} · {formatNumber(c.emails.length)} inbox
                                {c.emails.length === 1 ? "" : "es"}
                              </div>
                              {list.length === 0 ? (
                                <p className="text-[11px] text-muted-foreground">Week 2 changes nothing here.</p>
                              ) : (
                                <table className="w-full text-[11px]">
                                  <thead className="text-muted-foreground">
                                    <tr>
                                      <th className="py-0.5 text-left font-normal">Setting</th>
                                      <th className="py-0.5 text-right font-normal">Week 1</th>
                                      <th className="py-0.5 text-right font-normal">Week 2</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {list.map((f) => (
                                      <tr key={f.key} className={f.changed ? "" : "text-muted-foreground"}>
                                        <td className="py-0.5">{f.label}</td>
                                        <td className="py-0.5 text-right tabular-nums">{f.from ?? "—"}</td>
                                        <td className={`py-0.5 text-right tabular-nums ${f.changed ? "font-medium" : ""}`}>{f.to}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                              {!c.fromRows && (
                                <p className="mt-1 text-[10px] text-muted-foreground">
                                  Week 1 is not known for this one: its run is no longer kept.
                                </p>
                              )}
                            </div>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
