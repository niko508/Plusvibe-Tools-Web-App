"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { BlockedDomainsView } from "@/lib/jobs/blocked-domains-types";
import { isBlocked } from "@/lib/jobs/blocked-inboxes-types";
import {
  fetchBlockedDomains,
  blockedInboxAction,
  ApiClientError,
} from "@/lib/api-client";
import { useApiKey } from "@/lib/use-api-key";
import { ConnectPrompt } from "@/components/connect-prompt";
import { EmptyState, Spinner } from "@/components/ui";
import { AlertIcon, ChevronDownIcon, FireIcon, TrashIcon } from "@/components/icons";
import { formatNumber } from "@/lib/format";
import { InboxCard } from "./inbox-card";
import { BlockedDomainsList, blockedDomainRows } from "./blocked-lists";
import { StatsView } from "./stats-view";
import { GoogleStopsView, isGoogleStop } from "./google-stops";
import { WatchingView, isWatched, needsDecision } from "./watching";
import { SettingsView } from "./settings-view";
import { DomainEventCard, TenantBlocksView, isTenantBlock, isWholeDomainBlock } from "./tenant-blocks";

/** Polled while anything is in flight; slower otherwise, since Clay drives it. */
const POLL_ACTIVE_MS = 2000;
const POLL_IDLE_MS = 20000;
/** Recent runs shown on Home before "more". */
const RECENT = 15;

type Section = "home" | "watching" | "domains" | "tenants" | "google" | "stats" | "settings";
const SECTIONS: { id: Section; label: string }[] = [
  { id: "home", label: "Home" },
  { id: "watching", label: "Watching" },
  { id: "domains", label: "Blocked Domains" },
  { id: "tenants", label: "Tenant Blocks" },
  { id: "google", label: "Stop Sending to Google" },
  { id: "stats", label: "Stats" },
  { id: "settings", label: "Settings" },
];

export function BlockedDomainsTool() {
  const { hasKey, ready } = useApiKey();

  const [section, setSection] = useState<Section>("home");
  const [view, setView] = useState<BlockedDomainsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [recentShown, setRecentShown] = useState(RECENT);
  const [passedOpen, setPassedOpen] = useState(false);
  /** Domains whose inboxes were just deleted or kept here: folded away at once, before the server catches up. */
  const [decidedNow, setDecidedNow] = useState<Set<string>>(() => new Set());
  const [decidedOpen, setDecidedOpen] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const [passedShown, setPassedShown] = useState(RECENT);
  const [otherShown, setOtherShown] = useState(RECENT);
  const [confirmingAll, setConfirmingAll] = useState(false);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    try {
      setView(await fetchBlockedDomains());
    } catch (err) {
      // A failed poll isn't worth a banner — the automation runs server-side
      // regardless of whether this page can reach it.
      if (err instanceof ApiClientError && err.status === 401) setError(err.message);
    }
  }, []);

  useEffect(() => {
    if (ready && hasKey) void refresh();
    else if (ready && !hasKey) setView(null);
  }, [ready, hasKey, refresh]);

  useEffect(() => {
    if (pollRef.current) clearTimeout(pollRef.current);
    if (!view) return;
    const busy = (s: string) => s === "queued" || s === "working" || s === "deleting";
    const active =
      view.jobs.some((j) => busy(j.status)) ||
      (view.inboxJobs ?? []).some((j) => busy(j.status)) ||
      (view.inboxDomains ?? []).some((d) => (d.cancelRequestedAt !== undefined && d.cancelledAt === undefined) || d.watch?.running === true);
    pollRef.current = setTimeout(() => void refresh(), active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    return () => {
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, [view, refresh]);

  async function withBusy(id: string, fn: () => Promise<unknown>) {
    setBusyId(id);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusyId(null);
      await refresh();
    }
  }

  async function confirmAll() {
    setConfirmingAll(true);
    setError(null);
    try {
      await blockedInboxAction({ action: "confirm-all" });
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setConfirmingAll(false);
      await refresh();
    }
  }

  if (!ready) return <div className="pv-card h-40 animate-pulse" />;
  if (!hasKey) return <ConnectPrompt onConnected={refresh} />;

  const inboxJobs = view?.inboxJobs ?? [];
  const domainJobs = view?.jobs ?? [];
  const blocked = inboxJobs.filter(isBlocked);
  // Inboxes stopped with their whole domain are decided on the domain's card, not one by one.
  const waiting = inboxJobs.filter((j) => j.status === "awaiting_confirmation" && !j.cancelledWithDomain);
  const domainInboxes = (domain: string) => inboxJobs.filter((j) => j.cancelledWithDomain && j.domain === domain);
  const domainCount = blockedDomainRows(inboxJobs, view?.inboxDomains ?? []).length;
  const domainsWaiting = new Set(inboxJobs.filter((j) => j.cancelledWithDomain && j.status === "awaiting_confirmation").map((j) => j.domain)).size;
  const stats = {
    checked: inboxJobs.length,
    waiting: waiting.length + domainsWaiting,
    blocked: blocked.length,
    deleted: inboxJobs.filter((j) => j.status === "deleted").length,
    passed: inboxJobs.filter((j) => j.status === "passed").length,
  };
  // Inboxes waiting their turn are counted, not listed: Clay can send hundreds at once.
  const inLine = inboxJobs.filter((j) => j.status === "queued").length;
  const checkingNow = inboxJobs.filter((j) => j.status === "working").length;
  const domainsInLine = (view?.inboxDomains ?? []).filter((d) => d.cancelRequestedAt !== undefined && d.cancelledAt === undefined).length;
  // Home leads with what was blocked — inboxes and whole domains, newest
  // first. Waiting ones have their own section above; passed and the rest are
  // folded away, since there is nothing to do about them.
  // An inbox deleted with Delete inbox (or Delete all) leaves Home with it:
  // that click was the decision. One the automation deleted on its own stays
  // until removed, so it is seen. Either way it stays on Blocked Inboxes.
  const deletedByYou = (j: (typeof inboxJobs)[number]) => j.status === "deleted" && !j.autoDeleted;
  const onHome = inboxJobs.filter((j) => j.hiddenAt === undefined && j.status !== "queued" && j.status !== "working" && !deletedByYou(j));
  const blockedFeed = [
    ...onHome
      .filter((j) => isBlocked(j) && j.status !== "awaiting_confirmation" && !j.cancelledWithDomain)
      .map((job) => ({ kind: "inbox" as const, key: job.id, at: job.blockedAt ?? job.createdAt, job })),
    ...(view?.inboxDomains ?? [])
      .filter((d) => d.hiddenAt === undefined && (isWholeDomainBlock(d) || d.notActiveAt !== undefined))
      .map((d) => ({ kind: "domain" as const, key: `domain:${d.domain}`, at: d.cancelledAt ?? d.notActiveAt ?? d.cancelRequestedAt ?? d.updatedAt, d })),
  ].sort((a, b) => b.at - a.at);
  // A domain whose inboxes have all been decided — deleting, deleted or kept
  // stopped — folds away under Home, so what still needs you stays on top.
  const decided = (domain: string) => {
    if (decidedNow.has(domain)) return true;
    const list = domainInboxes(domain);
    return list.length > 0 && !list.some((j) => j.status === "awaiting_confirmation" && !j.confirmedAt);
  };
  const mainFeed = blockedFeed.filter((item) => item.kind === "inbox" || !decided(item.d.domain));
  const decidedFeed = blockedFeed.filter((item) => item.kind === "domain" && decided(item.d.domain));
  const decideDomain = (key: string, domain: string, action: "confirm-domain" | "dismiss-domain") => {
    setDecidedNow((s) => new Set(s).add(domain));
    return withBusy(key, () => blockedInboxAction({ action, domain }));
  };
  // Every domain on Home still waiting on its inboxes, for Delete all.
  const waitingDomainItems = mainFeed.filter(
    (item): item is Extract<(typeof blockedFeed)[number], { kind: "domain" }> =>
      item.kind === "domain" && domainInboxes(item.d.domain).some((j) => j.status === "awaiting_confirmation" && !j.confirmedAt)
  );
  const waitingDomainInboxes = waitingDomainItems.reduce(
    (n, item) => n + domainInboxes(item.d.domain).filter((j) => j.status === "awaiting_confirmation" && !j.confirmedAt).length,
    0
  );
  const deleteAllDomains = () => {
    const n = waitingDomainItems.length;
    if (!window.confirm(`Delete all ${formatNumber(waitingDomainInboxes)} inboxes on ${formatNumber(n)} blocked domain${n === 1 ? "" : "s"}? This can't be undone.`)) return;
    setDecidedNow((s) => {
      const next = new Set(s);
      for (const item of waitingDomainItems) next.add(item.d.domain);
      return next;
    });
    return withBusy("domains:all", () => blockedInboxAction({ action: "confirm-all-domains" }));
  };
  const domainCard = (item: Extract<(typeof blockedFeed)[number], { kind: "domain" }>) => (
    <DomainEventCard
      key={item.key}
      d={item.d}
      inboxes={domainInboxes(item.d.domain)}
      busy={busyId === item.key}
      onDeleteAll={(domain) => decideDomain(item.key, domain, "confirm-domain")}
      onKeepAll={(domain) => decideDomain(item.key, domain, "dismiss-domain")}
      onRemove={(domain) => withBusy(item.key, () => blockedInboxAction({ action: "hide-domain", domain }))}
    />
  );
  const passedJobs = onHome.filter((j) => j.status === "passed");
  const otherJobs = onHome.filter((j) => !isBlocked(j) && j.status !== "passed");
  const otherErrors = otherJobs.filter((j) => j.status === "error" || j.status === "interrupted").length;

  const inboxCard = (job: (typeof inboxJobs)[number]) => (
    <InboxCard
      key={job.id}
      job={job}
      busy={busyId === job.id}
      onConfirm={(id) => withBusy(id, () => blockedInboxAction({ action: "confirm", jobId: id }))}
      onDismiss={(id) => withBusy(id, () => blockedInboxAction({ action: "dismiss", jobId: id }))}
      onRemove={(id) => withBusy(id, () => blockedInboxAction({ action: "remove", jobId: id }))}
    />
  );

  const badge = (id: Section) =>
    id === "home"
      ? stats.waiting
      : id === "watching"
        ? (view?.inboxDomains ?? []).filter((d) => isWatched(d) && !d.watch!.decision).length
      : id === "domains"
          ? domainCount
          : id === "tenants"
            ? (view?.inboxDomains ?? []).filter(isTenantBlock).length
            : id === "google"
              ? (view?.inboxDomains ?? []).filter(isGoogleStop).length
              : 0;

  return (
    <div className="space-y-5">
      <nav role="tablist" aria-label="Blocked Domains sections" className="flex flex-wrap items-center gap-2">
        {SECTIONS.map((s) => {
          const current = section === s.id;
          const n = badge(s.id);
          return (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={current}
              data-section={s.id}
              onClick={() => setSection(s.id)}
              className={`pv-chip ${current ? "pv-chip-active" : "hover:text-foreground"}`}
            >
              {s.label}
              {n > 0 && (
                <span
                  className={`rounded-full px-1.5 text-[10px] tabular-nums ${current ? "bg-accent/15" : "bg-muted"} ${s.id === "home" || (s.id === "watching" && (view?.inboxDomains ?? []).some(needsDecision)) ? "text-warning" : ""}`}
                  title={s.id === "home" ? "Blocked inboxes waiting for you" : undefined}
                >
                  {formatNumber(n)}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {section === "domains" && (
        <BlockedDomainsList jobs={inboxJobs} states={view?.inboxDomains ?? []} cancelAfter={view?.settings.cancelAfterDeleted ?? 13} />
      )}
      {section === "tenants" && (
        <TenantBlocksView states={view?.inboxDomains ?? []} jobs={inboxJobs} cancelAfter={view?.settings.cancelAfterDeleted ?? 13} />
      )}
      {section === "watching" && (
        <WatchingView
          states={view?.inboxDomains ?? []}
          busy={busyId?.startsWith("watch:") ? busyId.slice("watch:".length) : null}
          onAction={(action, domain) => withBusy(`watch:${domain}`, () => blockedInboxAction({ action, domain }))}
        />
      )}
      {section === "google" && (
        <GoogleStopsView
          states={view?.inboxDomains ?? []}
          busy={busyId?.startsWith("google:") ? busyId.slice("google:".length) : null}
          onTagAgain={(domain) => withBusy(`google:${domain}`, () => blockedInboxAction({ action: "google-stop", domain }))}
        />
      )}
      {section === "stats" && <StatsView inboxJobs={inboxJobs} domainJobs={domainJobs} states={view?.inboxDomains ?? []} />}
      {section === "settings" && <SettingsView view={view} onChanged={refresh} onError={setError} />}

      {section === "home" && (
        <>
          {view?.readiness &&
            (!view.readiness.webhookSecret || !view.readiness.serverKey || !view.readiness.spreadsheet || !view.readiness.sheetWriting) && (
              <button
                type="button"
                className="flex w-full items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-left text-sm text-warning"
                onClick={() => setSection("settings")}
                data-not-ready
              >
                <AlertIcon size={16} className="mt-0.5 shrink-0" />
                <span>The automation isn&apos;t fully set up on the server — see Settings.</span>
              </button>
            )}
          {stats.checked > 0 && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5" data-home-stats>
              <Stat label="Inboxes checked" value={stats.checked} />
              <Stat label="Waiting for you" value={stats.waiting} tone={stats.waiting > 0 ? "warning" : undefined} />
              <Stat label="Blocked" value={stats.blocked} tone={stats.blocked > 0 ? "danger" : undefined} />
              <Stat label="Deleted" value={stats.deleted} />
              <Stat label="Passed" value={stats.passed} />
            </div>
          )}

          {domainsInLine > 0 && (
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-xl border border-border bg-muted/40 px-4 py-3 text-left text-sm"
              data-domains-in-line
              onClick={() => setSection("tenants")}
            >
              <Spinner size={14} />
              <span>
                <strong className="tabular-nums">{formatNumber(domainsInLine)}</strong> {domainsInLine === 1 ? "domain" : "domains"} being blocked as a whole — see Tenant
                Blocks.
              </span>
            </button>
          )}
          {inLine + checkingNow > 0 && (
            <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 px-4 py-3 text-sm" data-in-line>
              <Spinner size={14} />
              {inLine > 0 ? (
                <span>
                  <strong className="tabular-nums">{formatNumber(inLine)}</strong> {inLine === 1 ? "inbox" : "inboxes"} in line to be checked
                  {checkingNow > 0 ? `, ${formatNumber(checkingNow)} being checked now` : ""}. They are taken a few at a time, so Plusvibe&apos;s
                  rate limit isn&apos;t swamped.
                </span>
              ) : (
                <span>
                  Checking{" "}
                  {checkingNow === 1
                    ? inboxJobs.find((j) => j.status === "working")?.email
                    : `${formatNumber(checkingNow)} inboxes`}
                  … Blocked ones show up below; passed ones fold into Passed Inboxes.
                </span>
              )}
            </div>
          )}

          {waiting.length > 0 && (
            <div className="space-y-3" data-waiting>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-warning">Blocked — waiting for you ({formatNumber(waiting.length)})</h2>
                <button type="button" className="pv-btn-ghost text-danger disabled:opacity-50" disabled={confirmingAll} onClick={confirmAll}>
                  {confirmingAll ? <Spinner size={14} /> : null} Delete all {formatNumber(waiting.length)}
                </button>
              </div>
              {waiting.map(inboxCard)}
            </div>
          )}

          {mainFeed.length > 0 ? (
            <div className="space-y-3" data-recent>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Blocked Inboxes &amp; Domains</h2>
                {waitingDomainItems.length > 1 && (
                  <button
                    type="button"
                    className="pv-btn-ghost text-danger disabled:opacity-50"
                    disabled={busyId === "domains:all"}
                    onClick={deleteAllDomains}
                    data-delete-all-domains
                  >
                    {busyId === "domains:all" ? <Spinner size={14} /> : <TrashIcon size={14} />} Delete all ({formatNumber(waitingDomainInboxes)} inboxes on{" "}
                    {formatNumber(waitingDomainItems.length)} domains)
                  </button>
                )}
              </div>
              {mainFeed.slice(0, recentShown).map((item) => (item.kind === "inbox" ? inboxCard(item.job) : domainCard(item)))}
              {mainFeed.length > recentShown && (
                <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setRecentShown((n) => n + RECENT)}>
                  {formatNumber(mainFeed.length - recentShown)} more
                </button>
              )}
            </div>
          ) : decidedFeed.length > 0 ? null : (
            waiting.length === 0 &&
            inboxJobs.length === 0 && (
              <EmptyState icon={<FireIcon />} title="No inboxes yet">
                Nothing has come through from Clay since the automation moved to inboxes. The webhook details are on Settings; point the Clay column at the
                sender inbox and every bounce lands here.
              </EmptyState>
            )
          )}

          {decidedFeed.length > 0 && (
            <Fold
              id="decided"
              title={`Deleted & kept domains (${formatNumber(decidedFeed.length)})`}
              note="Every inbox decided: deleting, deleted or kept stopped. Deletes carry on in the background."
              open={decidedOpen}
              onToggle={() => setDecidedOpen((v) => !v)}
            >
              {decidedFeed.map((item) => (item.kind === "domain" ? domainCard(item) : null))}
            </Fold>
          )}

          {passedJobs.length > 0 && (
            <Fold
              id="passed"
              title={`Passed Inboxes (${formatNumber(passedJobs.length)})`}
              note="Within the rule, or not judged: nothing was done to them."
              open={passedOpen}
              onToggle={() => setPassedOpen((v) => !v)}
            >
              {passedJobs.slice(0, passedShown).map(inboxCard)}
              {passedJobs.length > passedShown && (
                <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setPassedShown((n) => n + RECENT)}>
                  {formatNumber(passedJobs.length - passedShown)} more
                </button>
              )}
            </Fold>
          )}

          {otherJobs.length > 0 && (
            <Fold
              id="other"
              title={`Not found, left alone & errors (${formatNumber(otherJobs.length)})`}
              note={
                otherErrors > 0
                  ? `${formatNumber(otherErrors)} ended in an error and may need a look.`
                  : "Not in any workspace, or neither Microsoft nor Google."
              }
              warn={otherErrors > 0}
              open={otherOpen}
              onToggle={() => setOtherOpen((v) => !v)}
            >
              {otherJobs.slice(0, otherShown).map(inboxCard)}
              {otherJobs.length > otherShown && (
                <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setOtherShown((n) => n + RECENT)}>
                  {formatNumber(otherJobs.length - otherShown)} more
                </button>
              )}
            </Fold>
          )}

        </>
      )}
    </div>
  );
}

function errMessage(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error) return err.message;
  return "Something went wrong.";
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "warning" | "danger" }) {
  return (
    <div className="pv-card p-3">
      <div className="truncate text-[11px] text-muted-foreground">{label}</div>
      <div className={`mt-0.5 text-lg font-semibold tabular-nums ${tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : ""}`}>
        {formatNumber(value)}
      </div>
    </div>
  );
}

/** A folded section on Home: a title that opens it, and a line saying what's in it. */
function Fold({
  id,
  title,
  note,
  warn,
  open,
  onToggle,
  action,
  children,
}: {
  id: string;
  title: string;
  note: string;
  warn?: boolean;
  /** Shown at the end of the header line. */
  action?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-3" data-fold={id}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="flex items-center gap-1.5 text-sm font-semibold" onClick={onToggle} aria-expanded={open}>
          <ChevronDownIcon size={16} className={`transition-transform ${open ? "" : "-rotate-90"}`} />
          {title}
        </button>
        <span className={`text-xs ${warn ? "text-warning" : "text-muted-foreground"}`}>{note}</span>
        {action && <span className="ml-auto">{action}</span>}
      </div>
      {open && <div className="space-y-3">{children}</div>}
    </div>
  );
}
