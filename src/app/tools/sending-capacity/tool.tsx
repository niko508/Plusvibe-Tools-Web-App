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
  limitsInWords,
  usualLimit,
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
import { VolumeTargetsTool } from "@/app/tools/volume-targets/tool";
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
  // Two pages. Everything there is to READ is on the first: each workspace's
  // inboxes, its capacity, and how that stands against its volume target, in
  // one table. The second is only where the targets are typed in.
  const [view, setView] = useState<"capacity" | "set">("capacity");
  // Links from elsewhere (and the old Volume Targets address) open the second.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("view") === "targets") setView("set");
  }, []);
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
  const needs = useMemo(
    () => new Map(rows.map((r) => [r.workspaceId, needOf(targets[r.workspaceId] ?? EMPTY_CLIENT, r.counts)])),
    [rows, targets]
  );
  const againstTotals = useMemo(() => {
    const set = [...needs.values()].filter((n): n is ClientNeed => n !== null);
    const sum = (f: (n: ClientNeed) => number) => set.reduce((n, x) => n + f(x), 0);
    return {
      clients: set.length,
      short: set.filter((n) => n.delta < 0).length,
      target: sum((n) => n.target),
      capacity: sum((n) => n.capacity),
      google: sum((n) => Math.max(0, n.google?.need ?? 0)),
      azure: sum((n) => Math.max(0, n.azure?.need ?? 0)),
    };
  }, [needs]);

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

  const tabs = (
    <TabBar
      label="Sending Capacity pages"
      active={view}
      onChange={setView}
      tabs={[
        { key: "capacity", label: "Capacity" },
        { key: "set", label: "Set targets" },
      ]}
    />
  );

  return (
    <>
      <div className="mb-5">{tabs}</div>
      {/* Kept mounted while hidden, so figures typed but not yet saved survive a look at the other tab. */}
      <div className={view === "set" ? "" : "hidden"} data-set-targets>
        <VolumeTargetsTool embedded onTargets={setTargets} />
      </div>
      <div className={view === "capacity" ? "space-y-5" : "hidden"} data-capacity>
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
        {totals && <LimitsInUse totals={totals} />}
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
                    sub={(() => {
                      const set = totals.limitsComplete ? usualLimit(totals.limits[c]) : null;
                      return set === null || set === DAILY_PER_INBOX[c]
                        ? `${DAILY_PER_INBOX[c]} a day each`
                        : `counted at ${DAILY_PER_INBOX[c]} a day · ${set} set in Plusvibe`;
                    })()}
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

          {/* Per workspace */}
          {(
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
                  <table className="w-full min-w-[1120px] text-sm">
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
                        <th className={`${HEAD_CELL} text-right`}>Total Sending Capacity</th>
                        <th className={`${HEAD_CELL} border-l border-border text-right`}>Daily target</th>
                        <th className={`${HEAD_CELL} text-right`}>Against target</th>
                        <th className={`${HEAD_CELL} text-right`}>Lead mix</th>
                        <th className={`${HEAD_CELL} text-right`}>Google inboxes needed</th>
                        <th className={`${HEAD_CELL} rounded-tr-xl text-right`}>Azure inboxes needed</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {rows.map((r) => (
                        <Row
                          key={r.workspaceId}
                          row={r}
                          need={needs.get(r.workspaceId) ?? null}
                          measured={Boolean(targets[r.workspaceId]?.measured)}
                        />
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
                          {againstTotals.clients === 0 ? (
                            <td className="border-l border-border px-3 py-2 text-right text-xs font-normal text-muted-foreground" colSpan={5}>
                              No targets set yet
                            </td>
                          ) : (
                            <>
                              <td className="border-l border-border px-3 py-2 text-right tabular-nums">
                                {formatNumber(againstTotals.target)}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums" data-targets-total>
                                <Delta delta={againstTotals.capacity - againstTotals.target} />
                              </td>
                              <td className="px-3 py-2" />
                              <td className="px-3 py-2 text-right tabular-nums">
                                {againstTotals.google > 0 ? `+${formatNumber(againstTotals.google)}` : "—"}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {againstTotals.azure > 0 ? `+${formatNumber(againstTotals.azure)}` : "—"}
                              </td>
                            </>
                          )}
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              )}

              {rows.length > 0 && (
                <p className="text-xs text-muted-foreground" data-targets-note>
                  {againstTotals.clients === 0 ? (
                    <>
                      No workspace has a volume target yet.{" "}
                      <button type="button" className="text-accent hover:underline" onClick={() => setView("set")}>
                        Set targets
                      </button>{" "}
                      to see what each client is short of.
                    </>
                  ) : (
                    <>
                      Against target compares a client&apos;s total capacity with its daily target
                      {againstTotals.short > 0 ? ` — ${formatNumber(againstTotals.short)} short` : ""}. Inboxes needed:
                      how many to add (+) or that are spare, to carry the target at that lead mix — Microsoft and every
                      other mail server are sent from Azure, and new Azure inboxes are counted as Azure 25s. The bottom
                      row compares only clients with a target, and adds up only the inboxes to add.
                    </>
                  )}
                </p>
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
    </>
  );
}

const DASH = <span className="text-muted-foreground">—</span>;

function Row({ row, need, measured }: { row: WorkspaceCapacity; need: ClientNeed | null; measured: boolean }) {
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
      <td className="border-l border-border px-3 py-2 text-right tabular-nums" data-target-cell>
        {need ? formatNumber(need.target) : DASH}
      </td>
      <td className="px-3 py-2 text-right tabular-nums">{need ? <Delta delta={need.delta} /> : DASH}</td>
      <td className="whitespace-nowrap px-3 py-2 text-right text-xs text-muted-foreground">
        {!need ? (
          DASH
        ) : need.share === null ? (
          measured ? "No leads" : "Not measured"
        ) : (
          <span title={`${shareInWords(need.share)}${need.source === "typed" ? " · typed" : need.source === "thin" ? " · few leads" : ""}`}>
            {Math.round(need.share * 100)}% Google
          </span>
        )}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
        {need?.google ? (
          <span title={`has ${formatNumber(need.google.inboxes)} · ideal ${formatNumber(need.google.ideal)}`}>
            <Need need={need.google.need} />
          </span>
        ) : (
          DASH
        )}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
        {need?.azure ? (
          <span title={`has ${formatNumber(need.azure.inboxes)} · ideal ${formatNumber(need.azure.ideal)}`}>
            <Need need={need.azure.need} />
          </span>
        ) : (
          DASH
        )}
      </td>
    </tr>
  );
}

/**
 * The campaign limits the inboxes are actually set to in Plusvibe, per
 * category — next to the rates the capacity is counted at, with a warning
 * where the two have drifted apart.
 */
function LimitsInUse({ totals }: { totals: NonNullable<CapacityJob["totals"]> }) {
  if (!totals.limitsComplete) {
    return (
      <p className="text-xs text-muted-foreground" data-limits>
        Limits set in Plusvibe: press <strong>Refresh</strong> to read them.
      </p>
    );
  }
  const drift = CAPACITY_ORDER.map((c) => ({ c, set: usualLimit(totals.limits[c]) })).filter(
    (d) => d.set !== null && d.set !== DAILY_PER_INBOX[d.c]
  );
  return (
    <div className="space-y-1" data-limits>
      <p className="text-xs text-muted-foreground">
        Campaign limits set in Plusvibe now:{" "}
        {CAPACITY_ORDER.filter((c) => totals.counts[c] > 0).map((c) => (
          <span key={c} className="mr-3 inline-block">
            <span className="font-medium text-foreground">{COLUMN_LABELS[c]}</span> {limitsInWords(totals.limits[c])}
          </span>
        ))}
      </p>
      {drift.map(({ c, set }) => (
        <p key={c} className="flex gap-1.5 text-xs text-warning" data-limit-drift={c}>
          <AlertIcon size={13} className="mt-0.5 shrink-0" />
          <span>
            Most {COLUMN_LABELS[c]} are set to {set} a day in Plusvibe, but capacity counts them at{" "}
            {DAILY_PER_INBOX[c]}. If {set} is the new normal, change it under General Settings → Sending capacity.
          </span>
        </p>
      ))}
    </div>
  );
}
