// Sharing a batch of warmed inboxes out between the clients that are short.
//
// Start Outreach moves one batch to one client. With a few thousand inboxes
// ready and a dozen clients wanting some, that was a run, a look at Sending
// Capacity, another run — the question each time being "who is furthest
// short now?". This answers it once, for the whole batch.
//
// Each client's shortfall comes from Volume Targets: its daily target split by
// its lead mix, set against the inboxes it holds. Google domains go to the
// clients short of Google capacity and Azure ones to those short of Azure;
// the two never cover for each other, because a Google inbox sending to a
// Microsoft lead is the mismatch the targets exist to avoid.
//
// Everything is counted in EMAILS A DAY, so an Azure 50 (3 a day) and an
// Azure 25 (5 a day) are worth what they carry rather than one each.
//
// When there is not enough to go round, every short client gets the same
// fraction of what it lacks — not the biggest gap first, which would leave
// the smaller clients with nothing run after run.
//
// A domain is all-or-nothing, as everywhere in Start Outreach, so a share is
// met to the NEAREST domain: a client owed 60 emails a day gets a 125-a-day
// domain (nearer than none), one owed 50 does not. Oldest domains go first,
// and the same numbers always give the same split.
//
// Pure module — no API, no clock — so all of it is unit-tested.

import type { Category } from "@/lib/start-outreach/categories";

export type Side = "google" | "azure";
export const SIDES: Side[] = ["google", "azure"];
export const SIDE_LABELS: Record<Side, string> = { google: "Google", azure: "Azure" };

export const sideOf = (category: Category): Side => (category === "google" ? "google" : "azure");

/** A ready domain on offer. */
export interface ReadyDomain {
  domain: string;
  category: Category;
  /** Inboxes that would move. */
  ready: number;
  /** Every mailbox on the domain, ready or not. */
  total: number;
  /** Days warmed; null when nothing dates it. */
  days: number | null;
}

/** A client that is short, in emails a day per side. */
export interface ShortClient {
  workspaceId: string;
  name: string;
  google: number;
  azure: number;
}

export interface SideShare {
  /** Emails a day the client lacks, and its share of what is on offer. */
  short: number;
  share: number;
  /** What it was given. */
  domains: string[];
  inboxes: number;
  emails: number;
}

export interface ClientAllocation {
  workspaceId: string;
  name: string;
  google: SideShare;
  azure: SideShare;
  /** Both sides' domains, in the order they were taken. */
  domains: string[];
  inboxes: number;
  emails: number;
}

export interface SideSummary {
  /** Emails a day ready on this side, and lacked across the clients. */
  available: number;
  wanted: number;
  /** The fraction of each shortfall that is met: 1 when there is enough. */
  fraction: number;
  /** Ready domains nobody was given, and the inboxes on them. */
  leftoverDomains: string[];
  leftoverInboxes: number;
}

export interface Allocation {
  /** Only clients that were given something, most first. */
  clients: ClientAllocation[];
  google: SideSummary;
  azure: SideSummary;
  inboxes: number;
  domains: number;
}

export interface Rates {
  google: number;
  azure50: number;
  azure25: number;
}

/**
 * Only the domains whose every mailbox is ready are shared out.
 *
 * A domain with some inboxes still warming would send its ready ones to one
 * client now and the rest, in a later batch, quite possibly to another — and
 * a domain split between two clients is what "all-or-nothing" is there to
 * prevent. Those wait until the whole domain can go together.
 */
export function wholeDomains(domains: ReadyDomain[]): { whole: ReadyDomain[]; partial: ReadyDomain[] } {
  const whole: ReadyDomain[] = [];
  const partial: ReadyDomain[] = [];
  for (const d of domains) {
    if (d.ready <= 0) continue;
    (d.ready >= d.total ? whole : partial).push(d);
  }
  return { whole, partial };
}

const emptyShare = (short: number): SideShare => ({ short, share: 0, domains: [], inboxes: 0, emails: 0 });

/**
 * Shares the ready domains out.
 *
 * `clients` are the ones taking part — leaving a client out is how the page
 * skips it, and the rest are re-shared without it.
 */
export function allocate(domains: ReadyDomain[], clients: ShortClient[], rates: Rates): Allocation {
  const by = new Map<string, ClientAllocation>(
    clients.map((c) => [
      c.workspaceId,
      {
        workspaceId: c.workspaceId,
        name: c.name,
        google: emptyShare(Math.max(0, c.google)),
        azure: emptyShare(Math.max(0, c.azure)),
        domains: [],
        inboxes: 0,
        emails: 0,
      },
    ])
  );
  const summary = {} as Record<Side, SideSummary>;

  for (const side of SIDES) {
    const offered = domains
      .filter((d) => d.ready > 0 && sideOf(d.category) === side && rates[d.category] > 0)
      .map((d) => ({ ...d, emails: d.ready * rates[d.category] }))
      // Longest warmed first, then biggest, then by name — as a fill by size.
      .sort((a, b) => (b.days ?? -1) - (a.days ?? -1) || b.emails - a.emails || a.domain.localeCompare(b.domain));
    const available = offered.reduce((n, d) => n + d.emails, 0);
    const takers = [...by.values()].filter((c) => c[side].short > 0);
    const wanted = takers.reduce((n, c) => n + c[side].short, 0);
    const fraction = wanted > 0 ? Math.min(1, available / wanted) : 0;

    const remaining = new Map<string, number>();
    for (const c of takers) {
      c[side].share = c[side].short * fraction;
      remaining.set(c.workspaceId, c[side].share);
    }

    const leftoverDomains: string[] = [];
    let leftoverInboxes = 0;
    for (const d of offered) {
      // The client still owed the most; by name on a tie, so two runs agree.
      let best: ClientAllocation | null = null;
      for (const c of takers) {
        const r = remaining.get(c.workspaceId) ?? 0;
        const b = best ? (remaining.get(best.workspaceId) ?? 0) : -Infinity;
        if (r > b || (r === b && best && c.name.localeCompare(best.name) < 0)) best = c;
      }
      // To the nearest domain: taken when at least half of it is still owed.
      if (!best || (remaining.get(best.workspaceId) ?? 0) < d.emails / 2) {
        leftoverDomains.push(d.domain);
        leftoverInboxes += d.ready;
        continue;
      }
      remaining.set(best.workspaceId, (remaining.get(best.workspaceId) ?? 0) - d.emails);
      best[side].domains.push(d.domain);
      best[side].inboxes += d.ready;
      best[side].emails += d.emails;
      best.domains.push(d.domain);
      best.inboxes += d.ready;
      best.emails += d.emails;
    }
    summary[side] = { available, wanted, fraction, leftoverDomains, leftoverInboxes };
  }

  const given = [...by.values()]
    .filter((c) => c.domains.length > 0)
    .sort((a, b) => b.emails - a.emails || a.name.localeCompare(b.name));
  return {
    clients: given,
    google: summary.google,
    azure: summary.azure,
    inboxes: given.reduce((n, c) => n + c.inboxes, 0),
    domains: given.reduce((n, c) => n + c.domains.length, 0),
  };
}

const n = (v: number) => Math.round(v).toLocaleString("en-US");

/** One side in a line: what is ready against what is lacked. */
export function describeSide(side: Side, s: SideSummary): string {
  const label = SIDE_LABELS[side];
  if (s.available === 0) return `${label}: nothing ready.`;
  if (s.wanted === 0) return `${label}: ${n(s.available)} emails a day ready, and no client is short of ${label} capacity.`;
  if (s.fraction >= 1) {
    return `${label}: ${n(s.available)} emails a day ready, ${n(s.wanted)} lacked — every shortfall is covered${
      s.leftoverInboxes > 0 ? `, ${n(s.leftoverInboxes)} inboxes left over` : ""
    }.`;
  }
  return `${label}: ${n(s.available)} emails a day ready, ${n(s.wanted)} lacked — each client gets about ${Math.round(
    s.fraction * 100
  )}% of what it is short of.`;
}
