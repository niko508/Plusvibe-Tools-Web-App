// Create All Campaign Types, the build: which campaigns one original becomes,
// and which leads each of them gets.
//
// After the segment sort, an original holds one segment's leads. They are
// split two ways, in this order:
//
//   1 by role (optional, per vertical): job_title_category MARKETING is
//     Marketing, anything else — OWNER, empty, or another value — is Owner.
//     Each role needs ROLE_MIN leads to get a campaign of its own; a role
//     short of that joins the other one. Both short: one Owner campaign with
//     every lead, so the segment still gets one.
//
//   2 by mailbox provider, per role campaign: ESP_SPLIT_MIN leads or more
//     split into 🟡 (Google recipients) and 🔵 (Microsoft and everyone else),
//     a side with no leads not made at all. Fewer stay together in one 🟡🔵
//     campaign, sent from both kinds of inbox.
//
// Every campaign is named "<marker> (<role>) - NOT EDITED - <base>", the base
// being the original's name with any marker, role and NOT EDITED taken off:
//
//   🟡 (O) - NOT EDITED - Manufacturing - metals - AI SEO/GEO (December)
//   🟡🔵 (M) - NOT EDITED - Manufacturing - metals - AI SEO/GEO (December)
//   🔵 - NOT EDITED - Landscaping - tree service (December)      (no role split)
//
// "NOT EDITED" is the to-do list: it comes off by hand once the copy has been
// written for that campaign.
//
// Pure module — no API — so all of it is unit-tested.

import type { Esp } from "./esp";

export type Role = "O" | "M";
export type BuildPool = "google" | "microsoft" | "mixed";

export const ROLE_FIELD = "job_title_category";
/** Leads a role needs for a campaign of its own. */
export const ROLE_MIN = 100;
/** Leads a campaign needs before it is split into 🟡 and 🔵. */
export const ESP_SPLIT_MIN = 1000;
export const NOT_EDITED = "NOT EDITED";

export const POOL_MARKERS: Record<BuildPool, string> = { google: "🟡", microsoft: "🔵", mixed: "🟡🔵" };
export const ROLE_LABELS: Record<Role, string> = { O: "Owner", M: "Marketing" };

/** A lead's job_title_category, read wherever Plusvibe put it. */
export function roleFieldOf(lead: Record<string, unknown>): string {
  const holders: unknown[] = [lead, lead.custom_variables, lead.payload];
  for (const h of holders) {
    if (!h || typeof h !== "object") continue;
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
      if (k.trim().toLowerCase() !== ROLE_FIELD) continue;
      return v === null || v === undefined ? "" : String(v).trim();
    }
  }
  return "";
}

/** MARKETING is Marketing; OWNER, empty and anything else is Owner. */
export function roleOf(value: string): Role {
  return value.trim().toUpperCase() === "MARKETING" ? "M" : "O";
}

/**
 * The original's name with whatever an earlier build put in front taken off:
 * the 🟡 / 🔵 markers, "(O)" / "(M)", "NOT EDITED" and the dashes between.
 */
export function baseName(name: string): string {
  let s = name.trim();
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/^[🟡🔵]️?\s*/u, "")
      .replace(/^\((?:O|M)\)\s*/i, "")
      .replace(/^-\s*/, "")
      .replace(new RegExp(`^${NOT_EDITED}\\b\\s*`, "i"), "")
      .trim();
  }
  return s;
}

export function buildName(base: string, pool: BuildPool, role: Role | null): string {
  return `${POOL_MARKERS[pool]} ${role ? `(${role}) - ` : "- "}${NOT_EDITED} - ${base}`;
}

export interface BuildLead<T> {
  lead: T;
  role: Role;
  esp: Esp;
}

export interface PlannedCampaign<T> {
  /** Stable within one original: "O-google", "M-mixed", "-microsoft". */
  key: string;
  role: Role | null;
  pool: BuildPool;
  name: string;
  leads: T[];
}

export interface BuildPlan<T> {
  campaigns: PlannedCampaign<T>[];
  counts: {
    leads: number;
    owner: number;
    marketing: number;
    /** A role that was short of ROLE_MIN and joined the other. */
    merged: { from: Role; into: Role; leads: number } | null;
  };
}

/**
 * The campaigns one original becomes. Biggest first: the original itself
 * becomes the first, so the fewest leads have to move.
 */
export function planBuild<T>(leads: BuildLead<T>[], opts: { roleSplit: boolean; base: string }): BuildPlan<T> {
  const owner = leads.filter((l) => l.role === "O");
  const marketing = leads.filter((l) => l.role === "M");
  let merged: BuildPlan<T>["counts"]["merged"] = null;

  const groups: { role: Role | null; leads: BuildLead<T>[] }[] = [];
  if (!opts.roleSplit) {
    groups.push({ role: null, leads });
  } else if (owner.length >= ROLE_MIN && marketing.length >= ROLE_MIN) {
    groups.push({ role: "O", leads: owner }, { role: "M", leads: marketing });
  } else if (marketing.length >= ROLE_MIN) {
    // Marketing has enough and Owner does not: Owner joins Marketing.
    if (owner.length > 0) merged = { from: "O", into: "M", leads: owner.length };
    groups.push({ role: "M", leads: [...marketing, ...owner] });
  } else {
    if (marketing.length > 0) merged = { from: "M", into: "O", leads: marketing.length };
    groups.push({ role: "O", leads: [...owner, ...marketing] });
  }

  const campaigns: PlannedCampaign<T>[] = [];
  for (const g of groups) {
    if (g.leads.length === 0) continue;
    const roleKey = g.role ?? "";
    if (g.leads.length >= ESP_SPLIT_MIN) {
      const google = g.leads.filter((l) => l.esp === "GOOGLE").map((l) => l.lead);
      const rest = g.leads.filter((l) => l.esp !== "GOOGLE").map((l) => l.lead);
      if (google.length > 0) campaigns.push({ key: `${roleKey}-google`, role: g.role, pool: "google", name: buildName(opts.base, "google", g.role), leads: google });
      if (rest.length > 0) campaigns.push({ key: `${roleKey}-microsoft`, role: g.role, pool: "microsoft", name: buildName(opts.base, "microsoft", g.role), leads: rest });
    } else {
      campaigns.push({ key: `${roleKey}-mixed`, role: g.role, pool: "mixed", name: buildName(opts.base, "mixed", g.role), leads: g.leads.map((l) => l.lead) });
    }
  }
  campaigns.sort((a, b) => b.leads.length - a.leads.length || a.key.localeCompare(b.key));

  return { campaigns, counts: { leads: leads.length, owner: owner.length, marketing: marketing.length, merged } };
}

/** The pool tags a campaign of this pool carries, and so the inboxes it sends from. */
export function poolsOf(pool: BuildPool): ("google" | "microsoft")[] {
  return pool === "mixed" ? ["google", "microsoft"] : [pool];
}
