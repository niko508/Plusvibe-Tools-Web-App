"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiClientError,
  abortCapacityJob,
  deleteCapacityJob,
  fetchVolumeTargets,
  listCapacityJobs,
  startCapacityRefresh,
} from "@/lib/api-client";
import type { CapacityJob } from "@/lib/jobs/capacity-types";
import {
  CAPACITY_ORDER,
  COLUMN_LABELS,
  DAILY_PER_INBOX,
  excludedWorkspaces,
  csvNameFor,
  toCsv,
  type WorkspaceCapacity,
} from "@/lib/capacity/capacity";
import {
  EMPTY_CLIENT,
  needOf,
  shareInWords,
  type ClientNeed,
  type VolumeTargets,
} from "@/lib/volume-targets/targets";
import { Delta, Need } from "@/components/volume-need";
import Link from "next/link";
import { copyToClipboard } from "@/lib/clipboard";
import { formatNumber } from "@/lib/format";
import { useApiKey } from "@/lib/use-api-key";
import { useGeneralSettings } from "@/lib/general-settings/use-general-settings";
import { ConnectPrompt } from "@/components/connect-prompt";
import { StatCard } from "@/components/stat-card";
import { EmptyState, Spinner, TabBar } from "@/components/ui";
import { AlertIcon, CopyIcon, CheckIcon, DownloadIcon, GaugeIcon, RefreshIcon } from "@/components/icons";

// Sending Capacity: how much this account could send in a day, per workspace
// and all told.
//
// Reads only. The numbers are a plan, not a measurement — every inbox counts
// whether or not it is sending today, because capacity is what the
// infrastructure could carry, and that is what the page says.

const POLL_MS = 2000;

/**
 * One column heading. It stays put while the list scrolls past underneath it,
 * sitting just below the page header (h-16), because a row of bare numbers
 * means nothing once the heading that names each one has scrolled away.
 *
 * Sticky only holds against a scrolling ancestor, and the `overflow-x-auto`
 * the table sits in quietly makes that div one in BOTH axes — the headings
 * would stick to a box that never scrolls. So the sticking, the solid
 * background and dropping that overflow all start together at lg, where the
 * table fits without scrolling sideways and the page itself is the scroller.
 * Narrower than that the table scrolls sideways and the headings travel with
 * it, which is what you want while dragging it left and right.
 */
const HEAD_CELL =
  "bg-muted/50 px-3 py-2 font-medium lg:sticky lg:top-16 lg:z-20 lg:bg-muted" +
  " lg:shadow-[inset_0_-1px_0_hsl(var(--border))]";

export function CapacityTool() {
  const { hasKey, ready } = useApiKey();
  // Re-renders when General Settings arrive: the per-inbox figures and the left-out workspaces.
  useGeneralSettings();
  const [jobs, setJobs] = useState<CapacityJob[]>([]);
  const [targets, setTargets] = useState<VolumeTargets>({});
  // Two pages: the count itself, and the count set against the volume targets.
  // The second is a table as long as the first, so it gets its own view
  // rather than pushing the count a screen further down.
  const [view, setView] = useState<"capacity" | "targets">("capacity");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const lock = useRef(false);

  const refresh = useCallback(async () => {
    try {
      setJobs((await listCapacityJobs()).jobs);
      // The targets are a second question; the count shows without them.
      setTargets((await fetchVolumeTargets().catch(() => ({ targets: {} as VolumeTargets }))).targets);
    } catch {
      // a failed poll is not worth a banner
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (ready && hasKey) void refresh();
  }, [ready, hasKey, refresh]);

  // The newest run is the one on screen; older ones are only kept so a refresh
  // that goes wrong has something to fall back to.
  const job = jobs[0] ?? null;
  const running = job?.status === "running";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [running, refresh]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const rows = useMemo(() => job?.rows ?? [], [job]);
  const totals = job?.totals;

  // Each counted workspace against its volume target, where it has one.
  const against = useMemo(
    () =>
      rows
        .map((r) => ({ row: r, need: needOf(targets[r.workspaceId] ?? EMPTY_CLIENT, r.counts) }))
        .filter((x): x is { row: WorkspaceCapacity; need: ClientNeed } => x.need !== null)
        // Furthest short of its target first: that is where inboxes are wanted.
        .sort((a, b) => a.need.delta - b.need.delta || a.row.workspaceName.localeCompare(b.row.workspaceName)),
    [rows, targets]
  );
  const againstTotals = useMemo(() => {
    const sum = (f: (n: ClientNeed) => number) => against.reduce((n, x) => n + f(x.need), 0);
    return {
      target: sum((n) => n.target),
      capacity: sum((n) => n.capacity),
      google: sum((n) => Math.max(0, n.google?.need ?? 0)),
      azure: sum((n) => Math.max(0, n.azure?.need ?? 0)),
    };
  }, [against]);

  async function handleRefresh() {
    if (lock.current || running) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await startCapacityRefresh();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiClientError || err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiClientError || err instanceof Error ? err.message : "Something went wrong.");
    }
  };

  function handleDownload() {
    const blob = new Blob([toCsv(rows)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = csvNameFor(new Date());
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  if (!ready) return <div className="pv-card h-40 animate-pulse" />;
  if (!hasKey) return <ConnectPrompt onConnected={refresh} />;

  const pct = job && job.progress.total > 0 ? Math.round((job.progress.done / job.progress.total) * 100) : 0;

  return (
    <div className="space-y-5">
      {/* The Refresh button, and what the numbers rest on */}
      <div className="pv-card space-y-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="pv-btn-primary text-base disabled:opacity-50"
            disabled={busy || running}
            onClick={handleRefresh}
            data-refresh
          >
            {busy || running ? <Spinner /> : <RefreshIcon size={16} />}
            Refresh
          </button>
          <span className="text-xs text-muted-foreground">
            {running
              ? `Counting ${formatNumber(job.progress.done)} of ${formatNumber(job.progress.total)} workspaces…`
              : job
                ? `Last counted ${new Date(job.finishedAt ?? job.updatedAt).toLocaleString()}.`
                : "Reads every workspace's inboxes and counts what they run on. Nothing is changed."}
          </span>
          {running && (
            <button type="button" className="pv-btn-ghost text-xs" onClick={() => act(() => abortCapacityJob(job.id))}>
              Stop
            </button>
          )}
        </div>

        {running && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-accent transition-all duration-300" style={{ width: `${pct}%` }} />
          </div>
        )}

        <p className="text-xs text-muted-foreground" data-rates>
          A day&apos;s capacity per inbox:{" "}
          {CAPACITY_ORDER.map((c) => (
            <span key={c} className="mr-2 inline-block">
              <span className="font-medium text-foreground">{COLUMN_LABELS[c]}</span> {DAILY_PER_INBOX[c]}
            </span>
          ))}
          · Azure 25 is a domain with 25 mailboxes or fewer, Azure 50 one with more · every inbox counts, sending or not
        </p>
        <p className="text-xs text-muted-foreground" data-excluded>
          Always left out: {(() => {
            const names = excludedWorkspaces().map((w) => `“${w}”`);
            return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
          })()}
          {job && job.excluded.length > 0 ? ` · ${formatNumber(job.excluded.length)} skipped this run` : ""}
        </p>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {!loaded ? (
        <div className="pv-card h-40 animate-pulse" />
      ) : !job ? (
        <EmptyState icon={<GaugeIcon />} title="Nothing counted yet">
          Press <strong>Refresh</strong>. It reads every workspace and keeps going if you close this tab.
        </EmptyState>
      ) : (
        <>
          {/* The overview, above everything */}
          {totals && (
            <div className="space-y-3" data-overview>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
                {CAPACITY_ORDER.map((c) => (
                  <StatCard
                    key={c}
                    label={COLUMN_LABELS[c]}
                    value={formatNumber(totals.counts[c])}
                    sub={`${DAILY_PER_INBOX[c]} a day each`}
                  />
                ))}
              </div>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
                <StatCard label="Google Sending Capacity" value={formatNumber(totals.google)} sub="emails a day" />
                <StatCard label="Microsoft Sending Capacity" value={formatNumber(totals.microsoft)} sub="emails a day" />
                <StatCard
                  label="Total Sending Capacity"
                  value={formatNumber(totals.total)}
                  sub={`across ${formatNumber(totals.workspaces)} workspace${totals.workspaces === 1 ? "" : "s"}`}
                  health="good"
                />
              </div>
              {totals.uncategorized > 0 && (
                <p className="flex gap-1.5 text-xs text-warning" data-uncategorized>
                  <AlertIcon size={13} className="mt-0.5 shrink-0" />
                  <span>
                    {formatNumber(totals.uncategorized)} of {formatNumber(totals.inboxes)} inboxes are on domains that
                    are on neither Google nor Microsoft, so they carry no capacity here.
                  </span>
                </p>
              )}
            </div>
          )}

          {(job.errors ?? []).length > 0 && (
            <div className="space-y-1.5">
              {job.errors.slice(0, 3).map((e, i) => (
                <p key={i} className="flex gap-1.5 text-xs text-warning">
                  <AlertIcon size={13} className="mt-0.5 shrink-0" />
                  <span>{e}</span>
                </p>
              ))}
              {job.errors.length > 3 && (
                <p className="text-xs text-muted-foreground">+{job.errors.length - 3} more</p>
              )}
            </div>
          )}

          <TabBar
            label="Sending Capacity pages"
            active={view}
            onChange={setView}
            tabs={[
              { key: "capacity", label: "Capacity" },
              // The count is of clients short of their target: what is waiting there.
              { key: "targets", label: "Against targets", count: against.filter((x) => x.need.delta < 0).length || undefined },
            ]}
          />

          {/* Against the volume targets */}
          {view === "targets" && (
            <div className="pv-card space-y-3 p-4 sm:p-5" data-targets>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Against the volume targets</h2>
                <Link href="/tools/volume-targets" className="pv-btn-ghost text-xs">
                  Set targets
                </Link>
              </div>
              {against.length === 0 ? (
                <p className="rounded-xl border border-border px-3 py-6 text-center text-sm text-muted-foreground">
                  No workspace counted here has a volume target yet.{" "}
                  <Link href="/tools/volume-targets" className="text-accent hover:underline">
                    Set them in Volume Targets
                  </Link>{" "}
                  to see what each client is short of.
                </p>
              ) : (
                <>
                  <div className="overflow-x-auto rounded-xl border border-border">
                    <table className="w-full min-w-[840px] text-sm">
                      <thead className="text-xs text-muted-foreground">
                        <tr>
                          <th className="bg-muted/50 px-3 py-2 text-left font-medium">Plusvibe Workspace</th>
                          <th className="bg-muted/50 px-3 py-2 text-right font-medium">Daily target</th>
                          <th className="bg-muted/50 px-3 py-2 text-right font-medium">Capacity</th>
                          <th className="bg-muted/50 px-3 py-2 text-right font-medium">Against target</th>
                          <th className="bg-muted/50 px-3 py-2 text-left font-medium">Lead mix</th>
                          <th className="bg-muted/50 px-3 py-2 text-right font-medium">Google inboxes</th>
                          <th className="bg-muted/50 px-3 py-2 text-right font-medium">Azure inboxes</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {against.map(({ row, need }) => (
                          <tr key={row.workspaceId} className="hover:bg-muted/40" data-target-row={row.workspaceId}>
                            <td className="px-3 py-2">
                              <div className="truncate font-medium" title={row.workspaceName}>
                                {row.workspaceName}
                              </div>
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">{formatNumber(need.target)}</td>
                            <td className="px-3 py-2 text-right tabular-nums">{formatNumber(need.capacity)}</td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              <Delta delta={need.delta} />
                            </td>
                            <td className="px-3 py-2 text-xs text-muted-foreground">
                              {need.share === null ? (
                                targets[row.workspaceId]?.measured ? "No leads contacted to measure" : "Not measured yet"
                              ) : (
                                <>
                                  {shareInWords(need.share)}
                                  {need.source === "typed" ? " · typed" : need.source === "thin" ? " · few leads" : ""}
                                </>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {need.google ? (
                                <>
                                  <Need need={need.google.need} />
                                  <div className="text-[11px] text-muted-foreground">
                                    has {formatNumber(need.google.inboxes)} · ideal {formatNumber(need.google.ideal)}
                                  </div>
                                </>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {need.azure ? (
                                <>
                                  <Need need={need.azure.need} />
                                  <div className="text-[11px] text-muted-foreground">
                                    has {formatNumber(need.azure.inboxes)} · ideal {formatNumber(need.azure.ideal)}
                                  </div>
                                </>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot className="border-t-2 border-border bg-muted/30 text-sm font-medium">
                        <tr data-targets-total>
                          <td className="px-3 py-2">
                            {formatNumber(against.length)} with a target
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatNumber(againstTotals.target)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatNumber(againstTotals.capacity)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            <Delta delta={againstTotals.capacity - againstTotals.target} />
                          </td>
                          <td className="px-3 py-2" />
                          <td className="px-3 py-2 text-right tabular-nums">
                            {againstTotals.google > 0 ? `+${formatNumber(againstTotals.google)}` : "—"}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            {againstTotals.azure > 0 ? `+${formatNumber(againstTotals.azure)}` : "—"}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Google and Azure inboxes: how many to add (+) or that are spare, to carry the target at that lead mix
                    — Microsoft and every other mail server are sent from Azure. New Azure inboxes are counted as Azure
                    25s. The bottom row adds up only the inboxes to add.
                  </p>
                </>
              )}
            </div>
          )}

          {/* Per workspace */}
          {view === "capacity" && (
            <div className="pv-card space-y-3 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">By workspace</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="pv-btn-ghost text-xs disabled:opacity-50"
                    disabled={rows.length === 0}
                    onClick={async () => {
                      if (await copyToClipboard(toCsv(rows))) setCopied(true);
                    }}
                    data-copy
                  >
                    {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                    {copied ? "Copied!" : "Copy"}
                  </button>
                  <button
                    type="button"
                    className="pv-btn-ghost text-xs disabled:opacity-50"
                    disabled={rows.length === 0}
                    onClick={handleDownload}
                    data-csv
                  >
                    <DownloadIcon size={14} />
                    CSV
                  </button>
                </div>
              </div>

              {rows.length === 0 ? (
                <p className="rounded-xl border border-border px-3 py-6 text-center text-sm text-muted-foreground">
                  {running ? "Counting…" : "No workspaces were counted."}
                </p>
              ) : (
                // The overflow comes off at lg so the headings can stick — see HEAD_CELL.
                <div className="overflow-x-auto rounded-xl border border-border lg:overflow-x-visible">
                  <table className="w-full min-w-[840px] text-sm">
                    <thead className="text-xs text-muted-foreground">
                      <tr>
                        <th className={`${HEAD_CELL} rounded-tl-xl text-left`}>Plusvibe Workspace</th>
                        {CAPACITY_ORDER.map((c) => (
                          <th key={c} className={`${HEAD_CELL} text-right`}>
                            {COLUMN_LABELS[c]}
                          </th>
                        ))}
                        <th className={`${HEAD_CELL} text-right`}>Google Sending Capacity</th>
                        <th className={`${HEAD_CELL} text-right`}>Microsoft Sending Capacity</th>
                        <th className={`${HEAD_CELL} rounded-tr-xl text-right`}>Total Sending Capacity</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {rows.map((r) => (
                        <Row key={r.workspaceId} row={r} />
                      ))}
                    </tbody>
                    {totals && (
                      <tfoot className="border-t-2 border-border bg-muted/30 text-sm font-medium">
                        <tr data-totals-row>
                          <td className="px-3 py-2">All workspaces</td>
                          {CAPACITY_ORDER.map((c) => (
                            <td key={c} className="px-3 py-2 text-right tabular-nums">
                              {formatNumber(totals.counts[c])}
                            </td>
                          ))}
                          <td className="px-3 py-2 text-right tabular-nums">{formatNumber(totals.google)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatNumber(totals.microsoft)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatNumber(totals.total)}</td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              )}

              {!running && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="pv-btn-ghost text-xs"
                    onClick={() => act(() => deleteCapacityJob(job.id))}
                  >
                    Clear this count
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Row({ row }: { row: WorkspaceCapacity }) {
  return (
    <tr className="hover:bg-muted/40" data-workspace={row.workspaceId}>
      <td className="px-3 py-2">
        <div className="truncate font-medium" title={row.workspaceName}>
          {row.workspaceName}
        </div>
        {row.uncategorized > 0 && (
          <div className="text-[11px] text-muted-foreground">
            {formatNumber(row.uncategorized)} on neither provider
          </div>
        )}
      </td>
      {CAPACITY_ORDER.map((c) => (
        <td key={c} className="px-3 py-2 text-right tabular-nums">
          {formatNumber(row.counts[c])}
        </td>
      ))}
      <td className="px-3 py-2 text-right tabular-nums">{formatNumber(row.google)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{formatNumber(row.microsoft)}</td>
      <td className="px-3 py-2 text-right font-medium tabular-nums">{formatNumber(row.total)}</td>
    </tr>
  );
}
