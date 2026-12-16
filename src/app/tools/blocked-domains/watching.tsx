"use client";

// Watching: domains Clay reported as Domain Blocked. Nothing is stopped — each
// keeps sending while its replies before and after the listing are compared
// with the rest of its workspace. A domain that comes out "affected" waits
// here for a person to remove it or keep it.

import { useMemo, useState } from "react";
import type { InboxDomainState } from "@/lib/jobs/blocked-inboxes-types";
import { EARLY_DAY, VERDICT_DAY, VERDICT_LABELS, compare, daysSince, pool, rateOoo, type Side } from "@/lib/blocked-inboxes/watch";
import { PROVIDER_LABELS } from "@/lib/plusvibe-providers";
import { formatNumber } from "@/lib/format";
import { EmptyState, Spinner } from "@/components/ui";
import { relativeTime } from "./inbox-card";

export function isWatched(d: InboxDomainState): boolean {
  return d.watch !== undefined;
}

/** Watched, flagged affected, and not yet decided: what the tab's badge counts. */
export function needsDecision(d: InboxDomainState): boolean {
  return d.watch?.verdict === "affected" && !d.watch.decision;
}

function status(d: InboxDomainState): { text: string; tone: string } {
  const w = d.watch!;
  if (w.decision === "removed") return { text: "Removed", tone: "text-danger" };
  if (w.decision === "kept") return { text: "Kept", tone: "text-muted-foreground" };
  if (w.verdict === "affected") return { text: "Affected — your call", tone: "text-danger" };
  if (w.verdict) return { text: VERDICT_LABELS[w.verdict], tone: w.verdict === "not-affected" ? "text-success" : "text-muted-foreground" };
  if (w.running) return { text: "Reading…", tone: "text-accent" };
  if (!w.before) return { text: w.errors.length > 0 ? "Couldn't be read yet" : "In line", tone: w.errors.length > 0 ? "text-warning" : "text-accent" };
  const day = daysSince(w.listedAt, Date.now());
  return { text: `Watching · day ${day} of ${VERDICT_DAY}`, tone: "text-accent" };
}

const pct = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `${n}%`);

function SideCell({ side }: { side?: Side }) {
  if (!side) return <span className="text-muted-foreground">—</span>;
  return (
    <span title={`${side.start} → ${side.end} · ${formatNumber(side.domain.replies + side.domain.ooo)} replies incl. OOO of ${formatNumber(side.domain.contacted)} contacted · workspace ${rateOoo(side.workspace)}%`}>
      {rateOoo(side.domain)}% <span className="text-muted-foreground">vs {rateOoo(side.workspace)}%</span>
    </span>
  );
}

export function WatchingView({
  states,
  busy,
  onAction,
}: {
  states: InboxDomainState[];
  busy: string | null;
  onAction: (action: "watch" | "watch-check" | "watch-remove" | "watch-keep", domain: string) => void;
}) {
  const [domain, setDomain] = useState("");
  const [confirming, setConfirming] = useState<string | null>(null);
  const list = useMemo(
    () =>
      states
        .filter(isWatched)
        .sort((a, b) => Number(needsDecision(b)) - Number(needsDecision(a)) || b.watch!.listedAt - a.watch!.listedAt),
    [states]
  );

  // Pooled: every watched domain with a look at or past the early day, by where it is hosted.
  const pooled = useMemo(() => {
    const groups: { label: string; rows: { before: Side; after: Side }[]; verdicts: Record<string, number> }[] = [];
    for (const provider of ["microsoft", "google"] as const) {
      const rows: { before: Side; after: Side }[] = [];
      const verdicts: Record<string, number> = {};
      for (const d of list) {
        const w = d.watch!;
        if (w.provider !== provider || !w.before) continue;
        const last = w.checks[w.checks.length - 1];
        if (!last || last.day < EARLY_DAY) continue;
        rows.push({ before: w.before, after: last.after });
        if (w.verdict) verdicts[w.verdict] = (verdicts[w.verdict] ?? 0) + 1;
      }
      groups.push({ label: `${PROVIDER_LABELS[provider]}-hosted`, rows, verdicts });
    }
    return groups;
  }, [list]);

  const addForm = (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!domain.trim()) return;
        onAction("watch", domain.trim());
        setDomain("");
      }}
    >
      <input className="pv-input max-w-xs" placeholder="domain.com" value={domain} aria-label="Domain to watch" onChange={(e) => setDomain(e.target.value)} />
      <button type="submit" className="pv-btn-ghost disabled:opacity-50" disabled={!domain.trim() || busy !== null} data-watch-add>
        Watch by hand
      </button>
    </form>
  );

  const intro = (
    <p className="text-xs text-muted-foreground">
      A domain Clay reports as Domain Blocked is no longer removed. It keeps sending, and its reply rate (OOO included) is compared with the
      rest of its workspace over the 30 days before the listing and the days since. At day {EARLY_DAY} only a collapse is flagged; at day{" "}
      {VERDICT_DAY} it is affected when its standing against the workspace has fallen by more than half. Nothing is removed until you say so.
      Tenant Block still blocks at once.
    </p>
  );

  if (list.length === 0) {
    return (
      <div className="space-y-4">
        {intro}
        <EmptyState title="Nothing is being watched">The next domain Clay sends with Domain Blocked = YES appears here.</EmptyState>
        {addForm}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {intro}

      <div className="grid gap-3 sm:grid-cols-2">
        {pooled.map((g) => {
          const p = pool(g.rows);
          return (
            <div key={g.label} className="pv-card p-4 text-xs" data-watch-pool={g.label}>
              <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{g.label} · all together</div>
              {g.rows.length === 0 ? (
                <p className="mt-2 text-muted-foreground">No domain has reached day {EARLY_DAY} yet.</p>
              ) : (
                <>
                  <p className="mt-2 text-sm text-foreground">
                    {formatNumber(p.n)} domain{p.n === 1 ? "" : "s"}: {rateOoo(p.before.domain)}% before → {rateOoo(p.after.domain)}% after
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    Their workspaces: {rateOoo(p.before.workspace)}% → {rateOoo(p.after.workspace)}%. Standing {pct(p.comparison.standingBefore)} →{" "}
                    {pct(p.comparison.standingAfter)}
                    {p.comparison.change !== null ? ` (${p.comparison.change}% of what it was)` : ""}.
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {Object.keys(g.verdicts).length === 0
                      ? "No verdicts yet."
                      : Object.entries(g.verdicts)
                          .map(([v, n]) => `${formatNumber(n)} ${VERDICT_LABELS[v as keyof typeof VERDICT_LABELS].toLowerCase()}`)
                          .join(" · ")}
                  </p>
                </>
              )}
            </div>
          );
        })}
      </div>

      {addForm}

      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-xs">
          <thead className="text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Domain</th>
              <th className="px-3 py-2">Workspace</th>
              <th className="px-3 py-2">Listed</th>
              <th className="px-3 py-2">Before · vs workspace</th>
              <th className="px-3 py-2">Since · vs workspace</th>
              <th className="px-3 py-2 text-right">Standing now</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {list.map((d) => {
              const w = d.watch!;
              const last = w.checks[w.checks.length - 1];
              const st = status(d);
              const c = w.before && last ? compare(w.before, last.after) : null;
              const mine = busy === d.domain;
              return (
                <tr key={d.domain} className="border-t border-border align-top" data-watch-row={d.domain}>
                  <td className="px-3 py-2">
                    <div className="font-medium text-foreground">{d.domain}</div>
                    <div className="text-muted-foreground">
                      {w.provider ? PROVIDER_LABELS[w.provider] : "—"}
                      {w.inboxes !== undefined ? ` · ${formatNumber(w.inboxes)} inbox${w.inboxes === 1 ? "" : "es"}` : ""}
                      {d.domainHost || d.registrar ? ` · ${d.domainHost ?? d.registrar}` : ""}
                    </div>
                    {w.errors.length > 0 && <div className="text-warning">{w.errors[w.errors.length - 1]}</div>}
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">{w.workspaceName || "—"}</td>
                  <td className="px-3 py-2 text-muted-foreground" title={new Date(w.listedAt).toLocaleString()}>
                    {relativeTime(w.listedAt)}
                    {w.hits > 0 ? ` · ${formatNumber(w.hits + 1)} hits` : ""}
                  </td>
                  <td className="px-3 py-2 tabular-nums">
                    <SideCell side={w.before} />
                  </td>
                  <td className="px-3 py-2 tabular-nums">
                    <SideCell side={last?.after} />
                    {last && <div className="text-muted-foreground">day {last.day}</div>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums" title="The domain's standing against its workspace now, as a share of its standing before the listing. 100% is unchanged.">
                    {pct(c?.change)}
                  </td>
                  <td className={`px-3 py-2 ${st.tone}`}>{st.text}</td>
                  <td className="px-3 py-2 text-right">
                    {mine ? (
                      <Spinner size={13} />
                    ) : w.decision ? null : confirming === d.domain ? (
                      <span className="flex flex-wrap justify-end gap-2">
                        <button
                          type="button"
                          className="text-danger underline"
                          onClick={() => {
                            setConfirming(null);
                            onAction("watch-remove", d.domain);
                          }}
                          data-watch-remove-confirm={d.domain}
                        >
                          Yes, block it
                        </button>
                        <button type="button" className="underline" onClick={() => setConfirming(null)}>
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <span className="flex flex-wrap justify-end gap-2">
                        <button type="button" className="underline disabled:opacity-50" disabled={busy !== null || w.running} onClick={() => onAction("watch-check", d.domain)}>
                          Check now
                        </button>
                        <button type="button" className="underline disabled:opacity-50" disabled={busy !== null} onClick={() => onAction("watch-keep", d.domain)}>
                          Keep
                        </button>
                        <button type="button" className="text-danger underline disabled:opacity-50" disabled={busy !== null} onClick={() => setConfirming(d.domain)} data-watch-remove={d.domain}>
                          Remove
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Remove blocks the domain the way Domain Blocked used to: every inbox stopped and deleted, the domain set Not Active and its tenant
        added to 🚯 Tenants to Cancel. Keep ends the watch with nothing touched.
      </p>
    </div>
  );
}
