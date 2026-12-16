// Sharing a set number of ready inboxes equally between chosen clients.
//
// The volume-target split (allocate-all) answers "who is short, and by how
// much?". This one answers a plainer question: "move 300 Microsoft inboxes,
// and give Ohana, AI Search Strategies and Momentum the same each."
//
// A domain is all-or-nothing, as everywhere in Start Outreach: every inbox on
// it goes to the same client. So "equal" means as equal as whole domains
// allow — 200 inboxes in domains of 25 between three clients is 75 / 75 / 50,
// not 66 each.
//
// How it fills:
//   - longest-warmed domains first, then bigger, then by name, so the same
//     numbers always pick the same domains;
//   - each domain goes to the client that has been given the fewest inboxes
//     so far (the order the clients were chosen in breaks a tie);
//   - the total never goes past the number asked for: a domain that would
//     overshoot is skipped and the next one tried, so domains of mixed sizes
//     can still land on the number.
//
// Pure module — no API, no clock — so all of it is unit-tested.

export interface SplitDomain {
  domain: string;
  /** Inboxes that would move. */
  ready: number;
  /** Days warmed; null when nothing dates it. */
  days: number | null;
}

export interface SplitClient {
  workspaceId: string;
  name: string;
}

export interface ClientShare extends SplitClient {
  /** The domains given to this client, in the order they were taken. */
  domains: string[];
  inboxes: number;
}

export interface EqualSplit {
  /** Every chosen client, in the order chosen — including any given nothing. */
  clients: ClientShare[];
  /** Inboxes given out, all told. */
  inboxes: number;
  domains: number;
  /** What was asked for, after being read as a whole number. */
  wanted: number;
  /** Ready inboxes on offer across every domain. */
  available: number;
  /**
   * Why the total is not what was asked for. Null when it landed exactly.
   *   "short"         there are not that many on offer
   *   "rounded-down"  whole domains cannot add up to it
   */
  shortfall: "short" | "rounded-down" | null;
}

export function splitEqually(domains: SplitDomain[], clients: SplitClient[], want: number): EqualSplit {
  const wanted = Number.isFinite(want) ? Math.max(0, Math.floor(want)) : 0;
  const offered = domains
    .filter((d) => d.ready > 0)
    .sort((a, b) => (b.days ?? -1) - (a.days ?? -1) || b.ready - a.ready || a.domain.localeCompare(b.domain));
  const available = offered.reduce((n, d) => n + d.ready, 0);

  // The same workspace chosen twice is one client.
  const seen = new Set<string>();
  const shares: ClientShare[] = [];
  for (const c of clients) {
    if (!c.workspaceId || seen.has(c.workspaceId)) continue;
    seen.add(c.workspaceId);
    shares.push({ ...c, domains: [], inboxes: 0 });
  }

  let total = 0;
  if (shares.length > 0 && wanted > 0) {
    for (const d of offered) {
      if (total === wanted) break;
      if (total + d.ready > wanted) continue; // would overshoot — try the next
      // Fewest so far; the earlier-chosen client wins a tie.
      let best = shares[0];
      for (const s of shares) if (s.inboxes < best.inboxes) best = s;
      best.domains.push(d.domain);
      best.inboxes += d.ready;
      total += d.ready;
    }
  }

  return {
    clients: shares,
    inboxes: total,
    domains: shares.reduce((n, s) => n + s.domains.length, 0),
    wanted,
    available,
    shortfall: total === wanted ? null : wanted > available ? "short" : "rounded-down",
  };
}

/** One line under the preview: what the split came to, and why if it is off. */
export function describeEqualSplit(s: EqualSplit, providerLabel: string): string {
  const n = (v: number) => v.toLocaleString("en-US");
  if (s.clients.length === 0) return "Tick the clients to share between.";
  if (s.wanted === 0) return `Type how many ${providerLabel} inboxes to move.`;
  if (s.available === 0) return `No ${providerLabel} domain is ready with every inbox on it.`;
  const what = `${n(s.inboxes)} inbox${s.inboxes === 1 ? "" : "es"} on ${n(s.domains)} domain${s.domains === 1 ? "" : "s"}`;
  if (s.shortfall === null) return `${what} — exactly ${n(s.wanted)}.`;
  if (s.shortfall === "short") return `${what} — every ${providerLabel} inbox on offer, ${n(s.wanted - s.available)} short of ${n(s.wanted)}.`;
  return `${what} — ${n(s.wanted)} is not a whole number of domains, so it rounds down.`;
}
