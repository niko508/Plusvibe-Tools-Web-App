// Watching a listed domain instead of removing it.
//
// A blocklist listing does not always hurt: most listed domains keep landing
// fine, and removing every one of them throws good domains away. So a domain
// Clay reports as Domain Blocked is WATCHED: nothing is stopped, and its
// replies are compared before and after the listing.
//
//   before   the 30 days up to the day before the listing
//   after    from the day after the listing to today
//
// The comparison is the domain's STANDING against the rest of its workspace
// on the same provider: its reply rate (OOO included) as a share of theirs.
// Campaign changes, holidays and list quality move the whole workspace, so
// they cancel out; a listing that hurts moves only the listed domain.
//
//   day 14   an early look: only a collapse (standing under a quarter of
//            what it was) is called affected
//   day 28   the verdict: standing under half of what it was is affected
//
// A Google-hosted domain has too few replies of its own to judge, so it is
// watched and counted in the pooled figures, never given a verdict.
//
// Nothing here removes anything: "affected" is a flag for a person.
//
// Pure module — no API calls — so all of it is unit-tested.

export const BEFORE_DAYS = 30;
export const EARLY_DAY = 14;
export const VERDICT_DAY = 28;
/** Standing must fall under this share of what it was to be affected. */
export const AFFECTED_SHARE = 0.5;
/** …and under this share at the early look. */
export const EARLY_SHARE = 0.25;
/** Leads contacted the domain needs on each side for its rate to mean anything. */
export const MIN_CONTACTED = 300;

export interface Figures {
  sent: number;
  contacted: number;
  replies: number;
  ooo: number;
}

export const NO_FIGURES: Figures = { sent: 0, contacted: 0, replies: 0, ooo: 0 };

export interface DayFigures extends Figures {
  /** YYYY-MM-DD */
  date: string;
}

export interface Side {
  start: string;
  end: string;
  domain: Figures;
  /** The rest of the workspace on the same provider — the domain itself left out. */
  workspace: Figures;
}

export type WatchVerdict =
  /** Standing fell under the bar. */
  | "affected"
  | "not-affected"
  /** Too few leads contacted, or no workspace to compare with. */
  | "too-little"
  /** Google-hosted: pooled only. */
  | "not-judged";

export interface Comparison {
  /** The domain's rate as a percentage of its workspace's, before and after. Null when it can't be worked out. */
  standingBefore: number | null;
  standingAfter: number | null;
  /** standingAfter as a percentage of standingBefore: 100 is unchanged, 40 is "fell to 40%". */
  change: number | null;
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function add(a: Figures, b: Figures): Figures {
  return { sent: a.sent + b.sent, contacted: a.contacted + b.contacted, replies: a.replies + b.replies, ooo: a.ooo + b.ooo };
}

/** Reply rate with OOO, percent of leads contacted. */
export function rateOoo(f: Figures): number {
  return f.contacted > 0 ? round(((f.replies + f.ooo) / f.contacted) * 100) : 0;
}

/** YYYY-MM-DD `days` after a YYYY-MM-DD (negative for before). */
export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Whole days from one instant to another. */
export function daysSince(from: number, now: number): number {
  return Math.floor((now - from) / 86_400_000);
}

/** The two windows for a domain listed on `listed` (YYYY-MM-DD), read on `today`. */
export function windows(listed: string, today: string): { before: { start: string; end: string }; after: { start: string; end: string } } {
  return {
    before: { start: shiftDate(listed, -BEFORE_DAYS), end: shiftDate(listed, -1) },
    after: { start: shiftDate(listed, 1), end: today },
  };
}

/** Daily rows summed over a window, both ends included. */
export function sumDays(days: DayFigures[], start: string, end: string): Figures {
  let out = NO_FIGURES;
  for (const d of days) if (d.date >= start && d.date <= end) out = add(out, d);
  return out;
}

/** The domain's rate as a percentage of its workspace's. Null without a workspace rate. */
export function standing(side: Pick<Side, "domain" | "workspace">): number | null {
  const ws = rateOoo(side.workspace);
  if (ws <= 0 || side.domain.contacted <= 0) return null;
  return round((rateOoo(side.domain) / ws) * 100, 1);
}

export function compare(before: Side, after: Side): Comparison {
  const standingBefore = standing(before);
  const standingAfter = standing(after);
  const change = standingBefore && standingAfter !== null ? round((standingAfter / standingBefore) * 100, 1) : null;
  return { standingBefore, standingAfter, change };
}

/**
 * What a check says, `day` days after the listing.
 *
 * Before the early day nothing is said. Between the early day and the verdict
 * day only a collapse is called; from the verdict day the answer is final
 * either way. Null means "still watching".
 */
export function judgeWatch(args: { day: number; googleHosted: boolean; before: Side; after: Side }): WatchVerdict | null {
  const { day, before, after } = args;
  if (day < EARLY_DAY) return null;
  if (args.googleHosted) return day >= VERDICT_DAY ? "not-judged" : null;
  const enough = before.domain.contacted >= MIN_CONTACTED && after.domain.contacted >= MIN_CONTACTED;
  const c = compare(before, after);
  const final = day >= VERDICT_DAY;
  if (!enough || c.change === null) return final ? "too-little" : null;
  if (c.change < (final ? AFFECTED_SHARE : EARLY_SHARE) * 100) return "affected";
  return final ? "not-affected" : null;
}

export const VERDICT_LABELS: Record<WatchVerdict, string> = {
  affected: "Affected",
  "not-affected": "Not affected",
  "too-little": "Too little to tell",
  "not-judged": "Not judged (Google-hosted)",
};

/** Several domains' sides as one: every domain's figures and every workspace's, summed. */
export function pool(sides: { before: Side; after: Side }[]): { n: number; before: Pick<Side, "domain" | "workspace">; after: Pick<Side, "domain" | "workspace">; comparison: Comparison } {
  const sum = (pick: (s: { before: Side; after: Side }) => Figures) => sides.reduce((a, s) => add(a, pick(s)), NO_FIGURES);
  const before = { start: "", end: "", domain: sum((s) => s.before.domain), workspace: sum((s) => s.before.workspace) };
  const after = { start: "", end: "", domain: sum((s) => s.after.domain), workspace: sum((s) => s.after.workspace) };
  return { n: sides.length, before, after, comparison: compare(before, after) };
}
