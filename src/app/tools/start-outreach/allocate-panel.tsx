"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiClientError,
  fetchVolumeTargets,
  listCapacityJobs,
  startAllocatedOutreach,
  type AllocateOutcome,
} from "@/lib/api-client";
import type { Workspace } from "@/lib/plusvibe-types";
import type { CapacityJob } from "@/lib/jobs/capacity-types";
import type { Category } from "@/lib/start-outreach/categories";
import type { DomainSummary } from "@/lib/start-outreach/readiness";
import { isExcluded } from "@/lib/capacity/capacity";
import { EMPTY_CLIENT, currentRates, needOf, type VolumeTargets } from "@/lib/volume-targets/targets";
import {
  SIDES,
  allocate,
  describeSide,
  sideOf,
  wholeDomains,
  type ReadyDomain,
  type ShortClient,
} from "@/lib/start-outreach/allocate-all";
import { describeEqualSplit, splitEqually } from "@/lib/start-outreach/equal-split";
import { FILL_PROVIDERS, FILL_PROVIDER_LABELS, type FillProvider } from "@/lib/start-outreach/autofill";
import { formatNumber } from "@/lib/format";
import { useGeneralSettings } from "@/lib/general-settings/use-general-settings";
import { Spinner } from "@/components/ui";
import { AlertIcon, CheckIcon, RefreshIcon } from "@/components/icons";
import { AllocateProgress, loadSplit, saveSplit, type Split } from "./allocate-progress";

// Share ready inboxes between clients, in one go — two ways:
//
//   By volume target  every ready inbox, shared by what each client is short
//                     of. The shortfalls come from Volume Targets and the last
//                     Sending Capacity count.
//   Equally           a set number of Google or Microsoft inboxes, shared
//                     evenly between the clients ticked here.
//
// Either way a domain goes whole to one client, and the panel only does the
// sharing out and queues one ordinary Start Outreach run per client. Nothing moves until the second
// press of the button. Once queued, the runs go on the server whether or not
// the page stays open, and the last split's progress shows here until hidden.

const errMessage = (err: unknown) =>
  err instanceof ApiClientError || err instanceof Error ? err.message : "Something went wrong.";

export function AllocatePanel({
  source,
  groups,
  categories,
  workspaces,
  onQueued,
}: {
  /** The warming workspace the list was fetched from. */
  source: { id: string; name: string } | null;
  /** The ready domains still on offer — nothing a run has already taken. */
  groups: DomainSummary[];
  categories: Map<string, Category>;
  workspaces: Workspace[];
  /** Addresses that now belong to a queued run. */
  onQueued: (emails: string[]) => void;
}) {
  // Re-renders when General Settings arrive: the per-inbox rates and the left-out workspaces.
  useGeneralSettings();
  // Open from the start: the client picker is the thing people come here for.
  const [open, setOpen] = useState(true);
  const [mode, setMode] = useState<"targets" | "equal">("equal");
  // Equal split: the provider, how many, and the clients in the order ticked.
  const [eqProvider, setEqProvider] = useState<FillProvider>("microsoft");
  const [eqWantRaw, setEqWantRaw] = useState("");
  const [eqClients, setEqClients] = useState<string[]>([]);
  const [targets, setTargets] = useState<VolumeTargets>({});
  const [capacity, setCapacity] = useState<CapacityJob | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  /** The last split queued from this browser, watched until it is hidden. */
  const [split, setSplit] = useState<Split | null>(null);
  useEffect(() => setSplit(loadSplit()), []);

  // The link under Step 2 jumps here; arriving by it opens the panel.
  useEffect(() => {
    const check = () => {
      if (window.location.hash === "#share-between-clients") setOpen(true);
    };
    check();
    window.addEventListener("hashchange", check);
    return () => window.removeEventListener("hashchange", check);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [t, jobs] = await Promise.all([fetchVolumeTargets(), listCapacityJobs()]);
      setTargets(t.targets);
      setCapacity(jobs.jobs.find((j) => j.status !== "running" && j.rows.length > 0) ?? null);
      setLoaded(true);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && mode === "targets" && !loaded && !loading) void load();
  }, [open, mode, loaded, loading, load]);

  // A new list, or a batch taken off it, is a new question.
  useEffect(() => {
    setConfirming(false);
  }, [groups, skipped, mode, eqProvider, eqWantRaw, eqClients]);

  // Only domains whose every mailbox is ready: a domain never ends up split
  // between two clients because part of it was still warming.
  const { whole: ready, partial } = useMemo(
    () =>
      wholeDomains(
        groups
          .filter((g) => g.ready > 0 && categories.has(g.domain))
          .map((g): ReadyDomain => ({ domain: g.domain, category: categories.get(g.domain)!, ready: g.ready, total: g.total, days: g.days }))
      ),
    [groups, categories]
  );
  const emailsOf = useMemo(() => new Map(groups.map((g) => [g.domain, g.readyEmails])), [groups]);

  // Every client that is short of something, by the targets and the last count.
  const short: ShortClient[] = useMemo(() => {
    const names = new Map(workspaces.map((w) => [w._id, w.name]));
    const out: ShortClient[] = [];
    for (const row of capacity?.rows ?? []) {
      if (row.workspaceId === source?.id || isExcluded(row.workspaceName)) continue;
      if (!names.has(row.workspaceId)) continue; // gone from the account since the count
      const need = needOf(targets[row.workspaceId] ?? EMPTY_CLIENT, row.counts);
      if (!need?.google || !need.azure) continue;
      const google = Math.max(0, -need.google.delta);
      const azure = Math.max(0, -need.azure.delta);
      if (google > 0 || azure > 0) out.push({ workspaceId: row.workspaceId, name: row.workspaceName, google, azure });
    }
    return out.sort((a, b) => b.google + b.azure - (a.google + a.azure) || a.name.localeCompare(b.name));
  }, [capacity, targets, workspaces, source]);

  const plan = useMemo(
    () => allocate(ready, short.filter((c) => !skipped.has(c.workspaceId)), currentRates()),
    [ready, short, skipped]
  );
  const givenBy = useMemo(() => new Map(plan.clients.map((c) => [c.workspaceId, c])), [plan]);
  const readyInboxes = ready.reduce((n, d) => n + d.ready, 0);

  // --- Equal split ---------------------------------------------------------
  const nameOf = (id: string) => workspaces.find((w) => w._id === id)?.name ?? id;
  /** Every workspace a batch could go to: not the warming one, not a left-out one. */
  const destinations = useMemo(
    () => workspaces.filter((w) => w._id !== source?.id && !isExcluded(w.name)),
    [workspaces, source]
  );
  const eqSide = eqProvider === "google" ? "google" : "azure";
  const eqWant = Number.parseInt(eqWantRaw, 10);
  const equal = useMemo(
    () =>
      splitEqually(
        ready.filter((d) => sideOf(d.category) === eqSide),
        eqClients.filter((id) => destinations.some((w) => w._id === id)).map((id) => ({ workspaceId: id, name: nameOf(id) })),
        Number.isFinite(eqWant) ? eqWant : 0
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, eqSide, eqClients, destinations, eqWant]
  );
  function toggleEqClient(id: string) {
    setEqClients((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  /** What the button would queue: one move per client given something. */
  const moves = useMemo(() => {
    const given =
      mode === "equal"
        ? equal.clients.filter((c) => c.domains.length > 0).map((c) => ({ workspaceId: c.workspaceId, domains: c.domains }))
        : plan.clients.map((c) => ({ workspaceId: c.workspaceId, domains: c.domains }));
    return given.map((c) => ({
      destWorkspaceId: c.workspaceId,
      domains: c.domains,
      emails: c.domains.flatMap((d) => emailsOf.get(d) ?? []),
    }));
  }, [mode, equal, plan, emailsOf]);
  const movingInboxes = moves.reduce((n, m) => n + m.emails.length, 0);

  async function handleQueue() {
    if (!source || moves.length === 0 || sending) return;
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setSending(true);
    setError(null);
    try {
      const res = await startAllocatedOutreach({ sourceWorkspaceId: source.id, moves });
      const next: Split = {
        at: Date.now(),
        runs: res.results.map((r: AllocateOutcome) => ({
          destWorkspaceId: r.destWorkspaceId,
          name: nameOf(r.destWorkspaceId),
          inboxes: r.inboxes ?? moves.find((m) => m.destWorkspaceId === r.destWorkspaceId)?.emails.length ?? 0,
          jobId: r.jobId,
          error: r.error,
        })),
      };
      setSplit(next);
      saveSplit(next);
      // Whatever was queued is spoken for, even if another client's run was refused.
      const queued = new Set(res.results.filter((r) => r.jobId).map((r) => r.destWorkspaceId));
      onQueued(moves.filter((m) => queued.has(m.destWorkspaceId)).flatMap((m) => m.emails));
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setSending(false);
      setConfirming(false);
    }
  }

  return (
    <div id="share-between-clients" className="scroll-mt-24 pv-card space-y-3 p-4 sm:p-5" data-allocate>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Share ready inboxes between clients</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            One run per client — an equal share of a number you set, or sized by what each is short of against its
            volume target. A domain always goes whole to one client.
          </p>
        </div>
        <button
          type="button"
          className="pv-btn-ghost text-sm disabled:opacity-50"
          disabled={!source || readyInboxes === 0}
          onClick={() => {
            setOpen((o) => !o);
          }}
          data-allocate-open
        >
          {open ? "Close" : `Split ${formatNumber(readyInboxes)} ready inboxes between clients`}
        </button>
      </div>

      {split && (
        <AllocateProgress
          split={split}
          onDismiss={() => {
            setSplit(null);
            saveSplit(null);
          }}
        />
      )}

      {open && (
        <>
          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">
              <AlertIcon size={16} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex flex-wrap gap-1" data-allocate-mode>
            {(
              [
                ["equal", "Equally between clients I pick"],
                ["targets", "By volume target shortfall"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                className={`pv-chip ${mode === m ? "pv-chip-active" : "hover:text-foreground"}`}
                onClick={() => setMode(m)}
                data-allocate-mode-option={m}
              >
                {label}
              </button>
            ))}
          </div>

          {partial.length > 0 && (
            <p className="text-xs text-muted-foreground" data-allocate-partial>
              {formatNumber(partial.length)} domain{partial.length === 1 ? " is" : "s are"} left out because not every
              inbox on {partial.length === 1 ? "it" : "them"} is ready yet (
              {formatNumber(partial.reduce((n, d) => n + d.ready, 0))} ready inboxes). A domain only moves whole, so it
              never ends up split between two clients.
            </p>
          )}

          {mode === "equal" ? (
            <div className="space-y-3" data-equal>
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label className="mb-1 block text-[11px] text-muted-foreground">Provider</label>
                  <div className="flex gap-1">
                    {FILL_PROVIDERS.map((p) => (
                      <button
                        key={p}
                        type="button"
                        className={`pv-chip ${eqProvider === p ? "pv-chip-active" : "hover:text-foreground"}`}
                        onClick={() => setEqProvider(p)}
                        data-equal-provider={p}
                      >
                        {FILL_PROVIDER_LABELS[p]}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-muted-foreground" htmlFor="equal-count">
                    Inboxes to move, all told
                  </label>
                  <input
                    id="equal-count"
                    type="number"
                    min={0}
                    step={1}
                    className="pv-input w-32 text-right tabular-nums"
                    placeholder="300"
                    value={eqWantRaw}
                    onChange={(e) => setEqWantRaw(e.target.value)}
                    data-equal-count
                  />
                </div>
                <p className="pb-2 text-xs text-muted-foreground">
                  {formatNumber(equal.available)} {FILL_PROVIDER_LABELS[eqProvider]} inboxes ready on whole domains
                </p>
              </div>

              <div>
                <div className="mb-1.5 flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-muted-foreground">
                    Clients ({formatNumber(eqClients.length)} picked)
                  </span>
                  {eqClients.length > 0 && (
                    <button type="button" className="pv-btn-ghost px-2 py-0.5 text-[11px]" onClick={() => setEqClients([])}>
                      Clear
                    </button>
                  )}
                </div>
                <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3" data-equal-clients>
                  {destinations.map((w) => (
                    <label
                      key={w._id}
                      className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-sm transition ${
                        eqClients.includes(w._id) ? "border-accent/50 bg-accent/5" : "border-border hover:bg-muted/40"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="accent-accent"
                        checked={eqClients.includes(w._id)}
                        onChange={() => toggleEqClient(w._id)}
                        data-equal-client={w._id}
                      />
                      <span className="truncate">{w.name}</span>
                    </label>
                  ))}
                </div>
              </div>

              <p className="text-xs text-muted-foreground" data-equal-summary>
                {describeEqualSplit(equal, FILL_PROVIDER_LABELS[eqProvider])} Longest-warmed domains first; each domain
                goes to whichever client has the fewest so far.
              </p>

              {equal.inboxes > 0 && (
                <div className="overflow-x-auto rounded-xl border border-border">
                  <table className="w-full min-w-[520px] text-sm">
                    <thead className="text-xs text-muted-foreground">
                      <tr>
                        <th className="bg-muted/50 px-3 py-2 text-left font-medium">Client</th>
                        <th className="bg-muted/50 px-3 py-2 text-right font-medium">Domains</th>
                        <th className="bg-muted/50 px-3 py-2 text-right font-medium">Inboxes</th>
                        <th className="bg-muted/50 px-3 py-2 text-left font-medium">Which domains</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {equal.clients.map((c) => (
                        <tr key={c.workspaceId} data-equal-row={c.workspaceId}>
                          <td className="px-3 py-2 font-medium">{c.name}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatNumber(c.domains.length)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            {c.inboxes > 0 ? `+${formatNumber(c.inboxes)}` : <span className="text-muted-foreground">—</span>}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground">{c.domains.join(", ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : loading && !loaded ? (
            <div className="h-24 animate-pulse rounded-xl bg-muted/40" />
          ) : !capacity ? (
            <p className="rounded-xl border border-border px-3 py-5 text-center text-sm text-muted-foreground">
              No capacity has been counted yet, so there is nothing to say who is short.{" "}
              <Link href="/tools/sending-capacity" className="text-accent hover:underline">
                Refresh Sending Capacity
              </Link>{" "}
              first.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>
                  Shortfalls are from the capacity counted {new Date(capacity.finishedAt ?? capacity.updatedAt).toLocaleString()}{" "}
                  and the targets in{" "}
                  <Link href="/tools/sending-capacity?view=targets" className="text-accent hover:underline">
                    Volume Targets
                  </Link>
                  .
                </span>
                <button type="button" className="pv-btn-ghost px-2 py-1 text-xs" onClick={load} disabled={loading}>
                  {loading ? <Spinner size={12} /> : <RefreshIcon size={12} />}
                  Read them again
                </button>
              </div>
              <p className="flex gap-1.5 text-xs text-warning">
                <AlertIcon size={13} className="mt-0.5 shrink-0" />
                <span>
                  Inboxes moved since that count are not in it. After a split has run, refresh Sending Capacity before
                  working out another, or the same shortfall is filled twice.
                </span>
              </p>

              <div className="space-y-1 text-xs text-muted-foreground" data-allocate-sides>
                {SIDES.map((s) => (
                  <p key={s}>{describeSide(s, plan[s])}</p>
                ))}
              </div>

              {short.length === 0 ? (
                <p className="rounded-xl border border-border px-3 py-5 text-center text-sm text-muted-foreground">
                  No client with a volume target and a measured lead mix is short of capacity.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-border">
                  <table className="w-full min-w-[760px] text-sm">
                    <thead className="text-xs text-muted-foreground">
                      <tr>
                        <th className="bg-muted/50 px-3 py-2 text-left font-medium">Client</th>
                        <th className="bg-muted/50 px-3 py-2 text-right font-medium">Short of, emails a day</th>
                        <th className="bg-muted/50 px-3 py-2 text-right font-medium">Google inboxes</th>
                        <th className="bg-muted/50 px-3 py-2 text-right font-medium">Azure inboxes</th>
                        <th className="bg-muted/50 px-3 py-2 text-right font-medium">Adds, emails a day</th>
                        <th className="bg-muted/50 px-3 py-2 text-right font-medium">Include</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {short.map((c) => {
                        const g = givenBy.get(c.workspaceId);
                        const off = skipped.has(c.workspaceId);
                        return (
                          <tr key={c.workspaceId} className={off ? "opacity-50" : "hover:bg-muted/40"} data-allocate-row={c.workspaceId}>
                            <td className="px-3 py-2 font-medium">{c.name}</td>
                            <td className="px-3 py-2 text-right text-xs tabular-nums text-muted-foreground">
                              {c.google > 0 ? `Google ${formatNumber(c.google)}` : ""}
                              {c.google > 0 && c.azure > 0 ? " · " : ""}
                              {c.azure > 0 ? `Azure ${formatNumber(c.azure)}` : ""}
                            </td>
                            {(["google", "azure"] as const).map((s) => (
                              <td key={s} className="px-3 py-2 text-right tabular-nums">
                                {g && g[s].inboxes > 0 ? (
                                  <>
                                    +{formatNumber(g[s].inboxes)}
                                    <div className="text-[11px] text-muted-foreground">
                                      {formatNumber(g[s].domains.length)} domain{g[s].domains.length === 1 ? "" : "s"}
                                    </div>
                                  </>
                                ) : (
                                  <span className="text-muted-foreground">—</span>
                                )}
                              </td>
                            ))}
                            <td className="px-3 py-2 text-right tabular-nums">
                              {g ? `+${formatNumber(g.emails)}` : <span className="text-muted-foreground">—</span>}
                            </td>
                            <td className="px-3 py-2 text-right">
                              <input
                                type="checkbox"
                                checked={!off}
                                onChange={() =>
                                  setSkipped((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(c.workspaceId)) next.delete(c.workspaceId);
                                    else next.add(c.workspaceId);
                                    return next;
                                  })
                                }
                                aria-label={`Include ${c.name}`}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

            </>
          )}

          <p className="text-xs text-muted-foreground">
            Each run uses the saved week 1 and week 2 settings, the active tag, the domain tags and the sheet update,
            like any other. Signatures use the client&apos;s saved details, else this warming workspace&apos;s, and are
            skipped when neither has a title and a company.{mode === "targets" ? " Untick a client to share its part among the rest." : ""}
          </p>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="pv-btn-primary disabled:opacity-50"
              disabled={sending || moves.length === 0 || !source}
              onClick={handleQueue}
              data-allocate-run
            >
              {sending ? <Spinner /> : confirming ? <CheckIcon size={16} /> : null}
              {confirming
                ? `Confirm: move ${formatNumber(movingInboxes)} inboxes to ${formatNumber(moves.length)} client${moves.length === 1 ? "" : "s"}`
                : `Queue ${formatNumber(moves.length)} run${moves.length === 1 ? "" : "s"} · ${formatNumber(movingInboxes)} inboxes`}
            </button>
            {confirming && !sending && (
              <button type="button" className="pv-btn-ghost text-xs" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
