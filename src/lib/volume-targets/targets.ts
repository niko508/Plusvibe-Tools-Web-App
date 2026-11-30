// Volume Targets: how many emails a day each client should be able to send,
// what its leads are made of, and so how many Google and Azure inboxes it
// ought to have.
//
// Three numbers per client:
//
//   target       emails a day the client is meant to carry — typed in
//   lead mix     the share of its leads on Google mail servers; the rest are on
//                Microsoft or anything else, and those are sent from Azure
//                inboxes. Measured from Plusvibe's sending history (new leads
//                contacted per recipient provider), or typed over
//   need         target × mix, set against the inboxes the client has
//
// The mix is measured on request and then kept, never re-read on its own: a
// client's targeting does not change from one day to the next, and a number
// the inbox purchases are planned on should not drift under them.
//
// Pure module — no API, no clock — so all of it is unit-tested.

import { DAILY_PER_INBOX, type CategoryCounts } from "@/lib/capacity/capacity";

// --- What is stored ----------------------------------------------------------

/** New leads contacted, by where the recipient's mail is hosted. */
export interface MixCounts {
  google: number;
  microsoft: number;
  other: number;
}

export interface MeasuredMix extends MixCounts {
  /** The window it was counted over, as YYYY-MM-DD. */
  from: string;
  to: string;
  /** When it was measured, epoch ms. */
  at: number;
}

export interface ClientTarget {
  /** Emails a day; null when none is set. */
  target: number | null;
  /** The Google share typed over the measured one, 0–1; null uses the measured. */
  googleShare: number | null;
  /** What the sending history said, when it has been read. */
  measured: MeasuredMix | null;
}

/** Keyed by workspace id. */
export type VolumeTargets = Record<string, ClientTarget>;

export const EMPTY_CLIENT: ClientTarget = { target: null, googleShare: null, measured: null };

/** How far back the lead mix is read. Half a year outlasts any one campaign. */
export const MIX_WINDOW_DAYS = 180;
/** Below this many leads the measured share is too thin to plan inboxes on. */
export const MIX_MIN_LEADS = 500;
export const MAX_TARGET = 1_000_000;

// --- Reading what was stored or typed ----------------------------------------

const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

function normalizeMeasured(raw: unknown): MeasuredMix | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const at = Number(r.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  return {
    google: count(r.google),
    microsoft: count(r.microsoft),
    other: count(r.other),
    from: String(r.from ?? ""),
    to: String(r.to ?? ""),
    at,
  };
}

/** One client, whatever was stored: anything unreadable becomes "not set". */
export function normalizeClient(raw: unknown): ClientTarget {
  if (!raw || typeof raw !== "object") return { ...EMPTY_CLIENT };
  const r = raw as Record<string, unknown>;
  const t = r.target === null || r.target === undefined || r.target === "" ? NaN : Number(r.target);
  const s = r.googleShare === null || r.googleShare === undefined || r.googleShare === "" ? NaN : Number(r.googleShare);
  return {
    target: Number.isFinite(t) && t >= 0 && t <= MAX_TARGET ? Math.round(t) : null,
    googleShare: Number.isFinite(s) && s >= 0 && s <= 1 ? s : null,
    measured: normalizeMeasured(r.measured),
  };
}

export function normalizeTargets(raw: unknown): VolumeTargets {
  const out: VolumeTargets = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!id) continue;
    out[id] = normalizeClient(v);
  }
  return out;
}

/** The target box: blank clears it, anything else has to be a whole number. */
export function parseTarget(raw: string): { value: number | null; problem: string | null } {
  const t = (raw ?? "").replace(/[,\s]/g, "");
  if (t === "") return { value: null, problem: null };
  const n = Number(t);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return { value: null, problem: "A target is a whole number of emails a day." };
  if (n > MAX_TARGET) return { value: null, problem: `A target can be at most ${MAX_TARGET.toLocaleString("en-US")}.` };
  return { value: n, problem: null };
}

/** The "Google %" box: blank means use the measured share. */
export function parseSharePercent(raw: string): { value: number | null; problem: string | null } {
  const t = (raw ?? "").replace(/[%\s]/g, "");
  if (t === "") return { value: null, problem: null };
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 100) return { value: null, problem: "The Google share is a percentage from 0 to 100." };
  return { value: n / 100, problem: null };
}

// --- The lead mix ------------------------------------------------------------

export const mixTotal = (m: MixCounts): number => m.google + m.microsoft + m.other;

/** The measured Google share, or null when nothing was contacted. */
export function measuredShare(m: MixCounts | null | undefined): number | null {
  if (!m) return null;
  const total = mixTotal(m);
  return total > 0 ? m.google / total : null;
}

export type ShareSource = "typed" | "measured" | "thin" | "none";

/**
 * The share a client is planned on: the typed one when there is one, else the
 * measured one. A measured share from too few leads is still used — it is the
 * best there is — but says so.
 */
export function effectiveShare(c: ClientTarget): { share: number | null; source: ShareSource } {
  if (c.googleShare !== null) return { share: c.googleShare, source: "typed" };
  const share = measuredShare(c.measured);
  if (share === null) return { share: null, source: "none" };
  return { share, source: mixTotal(c.measured!) < MIX_MIN_LEADS ? "thin" : "measured" };
}

/** The window the mix is read over, ending yesterday (today is still filling). */
export function mixWindow(now: Date, days = MIX_WINDOW_DAYS): { from: string; to: string } {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  const from = new Date(to.getTime() - (days - 1) * 86_400_000);
  return { from: day(from), to: day(to) };
}

// --- What a client needs -----------------------------------------------------

export interface Rates {
  google: number;
  azure50: number;
  azure25: number;
}

export const currentRates = (): Rates => ({
  google: DAILY_PER_INBOX.google,
  azure50: DAILY_PER_INBOX.azure50,
  azure25: DAILY_PER_INBOX.azure25,
});

export interface SideNeed {
  /** Emails a day this side should carry, and does. */
  target: number;
  capacity: number;
  /** capacity − target: negative is a shortfall. */
  delta: number;
  /** Inboxes the side has, and would have at the target. */
  inboxes: number;
  ideal: number;
  /** Inboxes to add (positive) or that are spare (negative), at today's rates. */
  need: number;
}

export interface ClientNeed {
  target: number;
  capacity: number;
  /** capacity − target: negative is a shortfall. */
  delta: number;
  /** Null when there is no lead mix to split the target by. */
  share: number | null;
  source: ShareSource;
  google: SideNeed | null;
  /** Azure: Microsoft and every other mail server are sent from here. */
  azure: SideNeed | null;
}

const perInbox = (emails: number, rate: number): number => (rate > 0 ? emails / rate : 0);

/**
 * What a client is short of, or has spare.
 *
 * New Azure inboxes are counted as Azure 25s — the only kind bought now — so
 * a shortfall of 500 emails a day reads as 100 inboxes whatever mix of 25s
 * and 50s the client already holds. The inboxes to add round UP (a part of an
 * inbox still has to be a whole one); spare ones round DOWN, so nothing is
 * called spare that the target still leans on.
 */
export function needOf(c: ClientTarget, counts: CategoryCounts, rates: Rates = currentRates()): ClientNeed | null {
  if (c.target === null) return null;
  const googleCap = counts.google * rates.google;
  const azureCap = counts.azure50 * rates.azure50 + counts.azure25 * rates.azure25;
  const capacity = googleCap + azureCap;
  const { share, source } = effectiveShare(c);
  const base = { target: c.target, capacity, delta: capacity - c.target, share, source };
  if (share === null) return { ...base, google: null, azure: null };

  const googleTarget = Math.round(c.target * share);
  const azureTarget = c.target - googleTarget;
  const side = (target: number, cap: number, inboxes: number, rate: number): SideNeed => {
    const delta = cap - target;
    const need = delta >= 0 ? -Math.floor(perInbox(delta, rate)) : Math.ceil(perInbox(-delta, rate));
    return { target, capacity: cap, delta, inboxes, ideal: Math.ceil(perInbox(target, rate)), need: need === 0 ? 0 : need };
  };
  return {
    ...base,
    google: side(googleTarget, googleCap, counts.google, rates.google),
    azure: side(azureTarget, azureCap, counts.azure50 + counts.azure25, rates.azure25),
  };
}

// --- In words ----------------------------------------------------------------

const num = (n: number) => Math.abs(n).toLocaleString("en-US");

/** "+120" to add, "38 spare", "on target". */
export function needInWords(need: number): string {
  if (need > 0) return `+${num(need)}`;
  if (need < 0) return `${num(need)} spare`;
  return "on target";
}

/** "−1,250" short, "+310" over, "on target". */
export function deltaInWords(delta: number): string {
  if (delta < 0) return `−${num(delta)}`;
  if (delta > 0) return `+${num(delta)}`;
  return "on target";
}

/** "62% Google · 38% Microsoft & other" */
export function shareInWords(share: number): string {
  const g = Math.round(share * 100);
  return `${g}% Google · ${100 - g}% Microsoft & other`;
}
