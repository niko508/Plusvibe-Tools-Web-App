"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiClientError,
  fetchVolumeTargets,
  fetchWorkspaces,
  listCapacityJobs,
  measureLeadMix,
  saveVolumeTargets,
} from "@/lib/api-client";
import type { Workspace } from "@/lib/plusvibe-types";
import type { CapacityJob } from "@/lib/jobs/capacity-types";
import { isExcluded } from "@/lib/capacity/capacity";
import {
  EMPTY_CLIENT,
  MIX_MIN_LEADS,
  MIX_WINDOW_DAYS,
  effectiveShare,
  measuredShare,
  mixTotal,
  needOf,
  parseSharePercent,
  parseTarget,
  type ClientTarget,
  type VolumeTargets,
} from "@/lib/volume-targets/targets";
import { formatNumber } from "@/lib/format";
import { useApiKey } from "@/lib/use-api-key";
import { useGeneralSettings } from "@/lib/general-settings/use-general-settings";
import { ConnectPrompt } from "@/components/connect-prompt";
import { EmptyState, Spinner } from "@/components/ui";
import { AlertIcon, CheckIcon, GaugeIcon, RefreshIcon } from "@/components/icons";
import { Delta, Need } from "@/components/volume-need";

// Volume Targets: the emails a day each client is meant to carry, and what its
// leads are made of. Sending Capacity sets these against the inboxes a client
// has; Start Outreach shares new inboxes out by them.
//
// The lead mix is measured when asked and then kept. Nothing here reads it
// again on its own, because the inboxes are bought on it.

const HEAD_CELL = "bg-muted/50 px-3 py-2 font-medium";

/** What is typed in a row; saved only by the Save button. */
interface Draft {
  target: string;
  share: string;
}

const draftOf = (c: ClientTarget): Draft => ({
  target: c.target === null ? "" : String(c.target),
  share: c.googleShare === null ? "" : String(Math.round(c.googleShare * 1000) / 10),
});

const pctOf = (share: number) => `${Math.round(share * 100)}%`;

export function VolumeTargetsTool({
  embedded = false,
  onTargets,
}: {
  /** Inside Sending Capacity: only what is typed in, the figures being in its main table. */
  embedded?: boolean;
  /** Told whenever the stored targets change, so the page around it can follow. */
  onTargets?: (targets: VolumeTargets) => void;
} = {}) {
  const { hasKey, ready } = useApiKey();
  // Re-renders when General Settings arrive: the left-out workspaces and the per-inbox rates.
  useGeneralSettings();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [targets, setTargets] = useState<VolumeTargets>({});
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [capacity, setCapacity] = useState<CapacityJob | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Workspace ids being measured, and how far a "measure all" has got. */
  const [measuring, setMeasuring] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const stop = useRef(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [ws, t, jobs] = await Promise.all([
        fetchWorkspaces(),
        fetchVolumeTargets(),
        listCapacityJobs().catch(() => ({ jobs: [] as CapacityJob[] })),
      ]);
      const counted = (ws.workspaces ?? [])
        .filter((w) => !isExcluded(w.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      setWorkspaces(counted);
      setTargets(t.targets);
      setDrafts(Object.fromEntries(counted.map((w) => [w._id, draftOf(t.targets[w._id] ?? EMPTY_CLIENT)])));
      // The newest count that finished with rows; a running one is half a table.
      setCapacity(jobs.jobs.find((j) => j.status !== "running" && j.rows.length > 0) ?? null);
    } catch (err) {
      setError(err instanceof ApiClientError || err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (ready && hasKey) void load();
  }, [ready, hasKey, load]);

  useEffect(() => {
    if (loaded) onTargets?.(targets);
  }, [targets, loaded]);

  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(t);
  }, [saved]);

  const countsBy = useMemo(
    () => new Map((capacity?.rows ?? []).map((r) => [r.workspaceId, r.counts])),
    [capacity]
  );

  // Each row as it would be saved, with what is wrong with it if anything.
  const rows = useMemo(
    () =>
      workspaces.map((w) => {
        const stored = targets[w._id] ?? EMPTY_CLIENT;
        const draft = drafts[w._id] ?? draftOf(stored);
        const t = parseTarget(draft.target);
        const s = parseSharePercent(draft.share);
        const client: ClientTarget = { target: t.value, googleShare: s.value, measured: stored.measured };
        const counts = countsBy.get(w._id);
        return {
          workspace: w,
          stored,
          draft,
          client,
          problem: t.problem ?? s.problem,
          dirty: t.value !== stored.target || s.value !== stored.googleShare,
          need: counts ? needOf(client, counts) : null,
        };
      }),
    [workspaces, targets, drafts, countsBy]
  );

  const dirty = rows.some((r) => r.dirty);
  const problems = rows.filter((r) => r.problem);
  const totalTarget = rows.reduce((n, r) => n + (r.client.target ?? 0), 0);
  const unmeasured = rows.filter((r) => !r.stored.measured);

  const edit = (id: string, patch: Partial<Draft>) =>
    setDrafts((d) => ({ ...d, [id]: { ...(d[id] ?? { target: "", share: "" }), ...patch } }));

  async function handleSave() {
    if (saving || problems.length > 0) return;
    setSaving(true);
    setError(null);
    try {
      const clients = Object.fromEntries(
        rows.map((r) => [r.workspace._id, { target: r.client.target, googleShare: r.client.googleShare }])
      );
      setTargets((await saveVolumeTargets(clients)).targets);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiClientError || err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setSaving(false);
    }
  }

  // One workspace a request, so the row says when it is done and a failure
  // costs one client rather than the batch.
  async function measure(ids: string[]) {
    if (measuring.size > 0 || ids.length === 0) return;
    stop.current = false;
    setError(null);
    setProgress(ids.length > 1 ? { done: 0, total: ids.length } : null);
    const failed: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      if (stop.current) break;
      const id = ids[i];
      setMeasuring(new Set([id]));
      try {
        const { client } = await measureLeadMix(id);
        setTargets((t) => ({ ...t, [id]: { ...(t[id] ?? EMPTY_CLIENT), measured: client.measured } }));
      } catch (err) {
        const name = workspaces.find((w) => w._id === id)?.name ?? id;
        failed.push(`${name} (${err instanceof Error ? err.message : "failed"})`);
      }
      if (ids.length > 1) setProgress({ done: i + 1, total: ids.length });
    }
    setMeasuring(new Set());
    setProgress(null);
    if (failed.length > 0) setError(`Could not measure the lead mix for ${failed.join(", ")}.`);
  }

  if (!ready) return <div className="pv-card h-40 animate-pulse" />;
  if (!hasKey) return <ConnectPrompt onConnected={load} />;

  const busyMeasuring = measuring.size > 0;

  return (
    <div className="space-y-5">
      <div className="pv-card space-y-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="pv-btn-primary text-base disabled:opacity-50"
            disabled={saving || !dirty || problems.length > 0}
            onClick={handleSave}
            data-save
          >
            {saving ? <Spinner /> : saved ? <CheckIcon size={16} /> : null}
            {saved ? "Saved" : "Save targets"}
          </button>
          <button
            type="button"
            className="pv-btn-ghost text-sm disabled:opacity-50"
            disabled={busyMeasuring || workspaces.length === 0}
            onClick={() => measure((unmeasured.length > 0 ? unmeasured : rows).map((r) => r.workspace._id))}
            data-measure-all
          >
            {busyMeasuring ? <Spinner /> : <RefreshIcon size={14} />}
            {unmeasured.length > 0 && unmeasured.length < rows.length
              ? `Measure the ${formatNumber(unmeasured.length)} not measured yet`
              : "Measure every lead mix"}
          </button>
          {busyMeasuring && progress && (
            <>
              <span className="text-xs text-muted-foreground">
                Measured {formatNumber(progress.done)} of {formatNumber(progress.total)}…
              </span>
              <button type="button" className="pv-btn-ghost text-xs" onClick={() => (stop.current = true)}>
                Stop
              </button>
            </>
          )}
          <span className="ml-auto text-xs text-muted-foreground" data-total>
            Targets add up to <span className="font-medium text-foreground">{formatNumber(totalTarget)}</span> emails a
            day
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          The <span className="font-medium text-foreground">lead mix</span> is the share of a client&apos;s leads on
          Google mail servers; the rest, on Microsoft or anything else, are sent from Azure inboxes. It is measured
          from the new leads contacted over the last {MIX_WINDOW_DAYS} days and then kept until you measure it again.
          Type a Google % to use your own figure instead.
        </p>
        {!embedded && (
        <p className="text-xs text-muted-foreground">
          {capacity ? (
            <>
              Capacity and inboxes needed use the count from {new Date(capacity.finishedAt ?? capacity.updatedAt).toLocaleString()} —{" "}
            </>
          ) : (
            <>No capacity has been counted yet, so there is nothing to set the targets against — </>
          )}
          <Link href="/tools/sending-capacity" className="text-accent hover:underline">
            open Sending Capacity
          </Link>{" "}
          to refresh it.
        </p>
        )}
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {!loaded ? (
        <div className="pv-card h-40 animate-pulse" />
      ) : workspaces.length === 0 ? (
        <EmptyState icon={<GaugeIcon />} title="No workspaces to set targets for">
          Every workspace this key sees is on the left-out list in General Settings.
        </EmptyState>
      ) : (
        <div className="pv-card p-4 sm:p-5">
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className={`w-full text-sm ${embedded ? "min-w-[640px]" : "min-w-[980px]"}`}>
              <thead className="text-xs text-muted-foreground">
                <tr>
                  <th className={`${HEAD_CELL} text-left`}>Plusvibe Workspace</th>
                  <th className={`${HEAD_CELL} text-right`}>Daily target</th>
                  <th className={`${HEAD_CELL} text-left`}>Lead mix, measured</th>
                  <th className={`${HEAD_CELL} text-right`}>Google %, typed</th>
                  {!embedded && (
                    <>
                    <th className={`${HEAD_CELL} text-right`}>Capacity</th>
                    <th className={`${HEAD_CELL} text-right`}>Against target</th>
                    <th className={`${HEAD_CELL} text-right`}>Google inboxes</th>
                    <th className={`${HEAD_CELL} text-right`}>Azure inboxes</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((r) => {
                  const id = r.workspace._id;
                  const m = r.stored.measured;
                  const share = measuredShare(m);
                  const eff = effectiveShare(r.client);
                  return (
                    <tr key={id} className="hover:bg-muted/40" data-workspace={id}>
                      <td className="px-3 py-2">
                        <div className="truncate font-medium" title={r.workspace.name}>
                          {r.workspace.name}
                        </div>
                        {r.problem && <div className="text-[11px] text-danger">{r.problem}</div>}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input
                          className="pv-input w-28 text-right tabular-nums"
                          inputMode="numeric"
                          placeholder="—"
                          value={r.draft.target}
                          onChange={(e) => edit(id, { target: e.target.value })}
                          aria-label={`Daily target for ${r.workspace.name}`}
                          data-target
                        />
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <div className="min-w-0">
                            {m && share !== null ? (
                              <>
                                <div className={eff.source === "typed" ? "text-muted-foreground line-through" : ""}>
                                  {pctOf(share)} Google · {pctOf(1 - share)} Microsoft &amp; other
                                </div>
                                <div className="text-[11px] text-muted-foreground">
                                  {formatNumber(mixTotal(m))} leads · {new Date(m.at).toLocaleDateString()}
                                  {mixTotal(m) < MIX_MIN_LEADS ? " · few leads, treat as rough" : ""}
                                </div>
                              </>
                            ) : m ? (
                              <span className="text-xs text-muted-foreground">No leads contacted in the window</span>
                            ) : (
                              <span className="text-xs text-muted-foreground">Not measured yet</span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="pv-btn-ghost ml-auto shrink-0 px-2 py-1 text-xs disabled:opacity-50"
                            disabled={busyMeasuring}
                            onClick={() => measure([id])}
                            title="Measure this client's lead mix again"
                            data-measure
                          >
                            {measuring.has(id) ? <Spinner size={12} /> : <RefreshIcon size={12} />}
                          </button>
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input
                          className="pv-input w-20 text-right tabular-nums"
                          inputMode="decimal"
                          placeholder={share !== null ? String(Math.round(share * 100)) : "—"}
                          value={r.draft.share}
                          onChange={(e) => edit(id, { share: e.target.value })}
                          aria-label={`Google share for ${r.workspace.name}`}
                          data-share
                        />
                      </td>
                      {!embedded && (
                        <>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {r.need ? formatNumber(r.need.capacity) : <span className="text-muted-foreground">—</span>}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {r.need ? <Delta delta={r.need.delta} /> : <span className="text-muted-foreground">—</span>}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {r.need?.google ? <Need need={r.need.google.need} /> : <span className="text-muted-foreground">—</span>}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {r.need?.azure ? <Need need={r.need.azure.need} /> : <span className="text-muted-foreground">—</span>}
                      </td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!embedded && <p className="mt-3 text-xs text-muted-foreground">
            Google and Azure inboxes: how many to add (+) or that are spare, to carry the target at that lead mix. New
            Azure inboxes are counted as Azure 25s.
          </p>}
        </div>
      )}
    </div>
  );
}
