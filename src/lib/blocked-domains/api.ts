import "server-only";

// Plusvibe calls the Blocked Domains automation needs, in the shapes it needs
// them: list workspaces, page an entire workspace's inboxes, stop an inbox
// sending, and delete it.

import {
  plusvibeGet,
  plusvibePut,
  plusvibePatch,
  plusvibePost,
} from "@/lib/plusvibe-server";
import { acquireSlot } from "@/lib/jobs/rate-limit";
import { readStatsRow, type InboxStats } from "@/lib/blocked-domains/performance";
import type { Workspace } from "@/lib/plusvibe-types";

const PAGE_SIZE = 100;
/** Enough for the largest workspace with room to spare. */
const MAX_PAGES = 200;
/** The bulk stats endpoint's documented cap on ids per call. */
const STATS_CHUNK = 100;

export interface Inbox {
  id: string;
  email: string;
  /** As Plusvibe reports it: ACTIVE, PAUSED, and so on. */
  status?: string;
  /** Campaign sends per day. 0 is a stopped inbox. */
  dailyLimit?: number;
  warmupStatus?: string;
  /**
   * GOOGLE_WORKSPACE, MICROSOFT365, or whatever else Plusvibe reports for a
   * plain SMTP mailbox. Read through bucketOf rather than compared directly.
   */
  provider?: string;
  /** Tag ids (or names) the inbox carries. */
  tags?: string[];
}

/**
 * Whether an inbox is still sending.
 *
 * Stopping one sets its daily limit to 0 and its warmup to INACTIVE, so a
 * limit of 0 is the signal — including for inboxes stopped by hand in
 * Plusvibe rather than by this automation. A missing limit falls back to the
 * account's own status, and an inbox that reports neither is counted as
 * sending, because claiming an inbox is stopped when it isn't is the more
 * expensive mistake.
 */
export function isSending(inbox: Inbox): boolean {
  if (typeof inbox.dailyLimit === "number") return inbox.dailyLimit > 0;
  if (inbox.status) return inbox.status.toUpperCase() === "ACTIVE";
  return true;
}

function readLimit(a: Record<string, unknown>, payload: Record<string, unknown>): number | undefined {
  for (const v of [a.daily_limit, payload.daily_limit, (payload.schedules as Record<string, unknown> | undefined)?.daily_limit]) {
    const n = typeof v === "number" ? v : v == null ? NaN : Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export async function listWorkspaces(apiKey: string): Promise<Workspace[]> {
  await acquireSlot();
  const data = await plusvibeGet<{ workspaces?: Workspace[] }>({
    apiKey,
    path: "/authenticate",
  });
  return (data.workspaces ?? []).filter((w) => w && w._id);
}

/**
 * Every inbox in a workspace.
 *
 * Paged through the shared rate limiter, because this runs unattended
 * alongside whatever else the app is doing and a domain scan can otherwise
 * spend the whole 5 req/s budget on its own.
 */
export async function listInboxes(
  apiKey: string,
  workspaceId: string
): Promise<Inbox[]> {
  const out: Inbox[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    await acquireSlot();
    const data = await plusvibeGet<unknown>({
      apiKey,
      path: "/account/list",
      query: {
        workspace_id: workspaceId,
        skip: String(page * PAGE_SIZE),
        limit: String(PAGE_SIZE),
      },
    });
    const raw = Array.isArray(data)
      ? (data as Array<Record<string, unknown>>)
      : Array.isArray((data as { accounts?: unknown })?.accounts)
        ? ((data as { accounts: Array<Record<string, unknown>> }).accounts)
        : [];
    for (const a of raw) {
      const id = String(a.id ?? a._id ?? "").trim();
      const email = String(a.email ?? "").trim();
      if (!id || !email) continue;
      const payload = (a.payload ?? {}) as Record<string, unknown>;
      out.push({
        id,
        email,
        status: a.status ? String(a.status) : undefined,
        dailyLimit: readLimit(a, payload),
        warmupStatus: a.warmup_status ? String(a.warmup_status) : undefined,
        provider: a.provider ? String(a.provider) : undefined,
        tags: (Array.isArray(payload.tags) ? payload.tags : Array.isArray(a.tags) ? a.tags : [])
          .map((t: unknown) => (t && typeof t === "object" ? String((t as { id?: unknown; _id?: unknown }).id ?? (t as { _id?: unknown })._id ?? "") : String(t)))
          .filter(Boolean),
      });
    }
    if (raw.length < PAGE_SIZE) break;
  }
  return out;
}

/**
 * The last-7-days figures for a set of inboxes.
 *
 * The bulk endpoint answers for up to 100 accounts in one call, which is the
 * whole domain in one request. It is newer than the per-account endpoint this
 * app has used all along, so a failure falls back to asking per inbox rather
 * than giving up — and giving up would mean stopping inboxes that are fine.
 */
export async function fetchInboxStats(
  apiKey: string,
  workspaceId: string,
  inboxes: Inbox[],
  range: { start: string; end: string },
  opts: { chart?: boolean } = {}
): Promise<{ rows: InboxStats[]; source: "bulk" | "per-inbox"; errors: string[] }> {
  const errors: string[] = [];
  const query = { workspace_id: workspaceId, start_date: range.start, end_date: range.end };

  const rows: InboxStats[] = [];
  try {
    for (let i = 0; i < inboxes.length; i += STATS_CHUNK) {
      const part = inboxes.slice(i, i + STATS_CHUNK);
      await acquireSlot();
      const data = await plusvibeGet<unknown>({
        apiKey,
        path: "/account/email-stats/bulk",
        query: {
          ...query,
          email_acc_ids: part.map((p) => p.id).join(","),
          // The daily chart is only asked for when the caller needs to know
          // when sending started; it makes every response a good deal larger.
          include_chart: opts.chart ? "true" : "false",
          limit: String(STATS_CHUNK),
        },
      });
      const raw = Array.isArray(data)
        ? (data as Array<Record<string, unknown>>)
        : Array.isArray((data as { accounts?: unknown })?.accounts)
          ? (data as { accounts: Array<Record<string, unknown>> }).accounts
          : [];
      for (const r of raw) {
        const row = readStatsRow(r);
        if (row) rows.push(row);
      }
    }
    return { rows, source: "bulk", errors };
  } catch (err) {
    errors.push(
      `Bulk stats unavailable (${err instanceof Error ? err.message : "failed"}); read one inbox at a time instead.`
    );
  }

  // Fallback: one call per inbox, through the endpoint the rest of the app uses.
  const perInbox: InboxStats[] = [];
  for (const inbox of inboxes) {
    try {
      await acquireSlot();
      const data = await plusvibeGet<Record<string, unknown>>({
        apiKey,
        path: "/account/email-stats",
        query: { ...query, email_acc_id: inbox.id },
      });
      const row = readStatsRow({ ...data, email_acc_id: inbox.id, email: inbox.email });
      if (row) perInbox.push(row);
    } catch (err) {
      errors.push(`${inbox.email}: could not read its stats (${err instanceof Error ? err.message : "failed"}).`);
    }
  }
  return { rows: perInbox, source: "per-inbox", errors };
}

/** One inbox's figures, day by day. */
export interface InboxDays {
  id: string;
  email: string;
  days: { date: string; sent: number; contacted: number; replies: number; ooo: number }[];
}

/**
 * Day-by-day figures for a set of inboxes, from the bulk endpoint's chart.
 * What a before/after comparison is cut from: one read covers both windows.
 */
export async function fetchInboxDays(
  apiKey: string,
  workspaceId: string,
  inboxes: Inbox[],
  range: { start: string; end: string }
): Promise<InboxDays[]> {
  const out: InboxDays[] = [];
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);
  for (let i = 0; i < inboxes.length; i += STATS_CHUNK) {
    const part = inboxes.slice(i, i + STATS_CHUNK);
    await acquireSlot();
    const data = await plusvibeGet<unknown>({
      apiKey,
      path: "/account/email-stats/bulk",
      query: {
        workspace_id: workspaceId,
        start_date: range.start,
        end_date: range.end,
        email_acc_ids: part.map((p) => p.id).join(","),
        include_chart: "true",
        limit: String(STATS_CHUNK),
      },
    });
    const raw = Array.isArray(data)
      ? (data as Array<Record<string, unknown>>)
      : Array.isArray((data as { accounts?: unknown })?.accounts)
        ? (data as { accounts: Array<Record<string, unknown>> }).accounts
        : [];
    for (const r of raw) {
      const chart = Array.isArray(r.chart) ? (r.chart as Array<Record<string, unknown>>) : [];
      out.push({
        id: String(r.email_acc_id ?? r.id ?? r._id ?? "").trim(),
        email: String(r.email ?? "").trim().toLowerCase(),
        days: chart
          .map((c) => ({
            date: String(c.date ?? "").slice(0, 10),
            sent: n(c.total_sent_count),
            contacted: n(c.total_new_lead_contacted_count ?? c.total_unique_contacted_count ?? c.total_contacted_count),
            replies: n(c.total_reply_count),
            ooo: n(c.total_ooo_reply_count),
          }))
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)),
      });
    }
  }
  return out;
}

/**
 * Stops a set of inboxes sending, without deleting them.
 *
 * Two calls, because they're two different things to Plusvibe:
 *   - `daily_limit: 0` stops campaign sending (the field allows 0)
 *   - warmup has to be switched off, not zeroed — `warmup_max_daily_limit`
 *     has a documented minimum of 1, so setting it to 0 is rejected
 *
 * This is the reversible half of handling a blocked domain, so it runs before
 * anyone is asked to confirm anything.
 */
export interface QuarantineResult {
  sendingStopped: boolean;
  warmupStopped: boolean;
  errors: string[];
}

export async function quarantineInboxes(
  apiKey: string,
  workspaceId: string,
  ids: string[]
): Promise<QuarantineResult> {
  const result: QuarantineResult = {
    sendingStopped: false,
    warmupStopped: false,
    errors: [],
  };
  if (ids.length === 0) return result;

  // The two halves are attempted independently. If warmup can't be switched
  // off, stopping campaign sending is still worth having — failing both
  // because one endpoint misbehaved would leave the domain sending.
  try {
    await acquireSlot();
    // PUT — /account/bulk-update
    await plusvibePut({
      apiKey,
      path: "/account/bulk-update",
      body: { workspace_id: workspaceId, ids, daily_limit: 0 },
    });
    result.sendingStopped = true;
  } catch (err) {
    result.errors.push(
      `campaign sending: ${err instanceof Error ? err.message : "failed"}`
    );
  }

  try {
    await acquireSlot();
    // PATCH, not PUT — the warmup endpoint is the one method that differs, and
    // Plusvibe answers an unrouted method with a 404 ("Page not found") rather
    // than a 405, which makes the mistake look like a bad path.
    await plusvibePatch({
      apiKey,
      path: "/account/bulk-update-warmup",
      body: { workspace_id: workspaceId, ids, warmup_status: "INACTIVE" },
    });
    result.warmupStopped = true;
  } catch (err) {
    result.errors.push(
      `warmup: ${err instanceof Error ? err.message : "failed"}`
    );
  }

  return result;
}

/**
 * Turns stopped inboxes back on: daily limit up, warmup active.
 *
 * The exact reverse of quarantineInboxes, and attempted in the same two
 * independent halves, so a warmup call that fails still leaves the limit
 * restored rather than the inbox half-on with nothing reported.
 */
export async function resumeInboxes(
  apiKey: string,
  workspaceId: string,
  ids: string[],
  dailyLimit: number
): Promise<QuarantineResult> {
  const result: QuarantineResult = {
    sendingStopped: false,
    warmupStopped: false,
    errors: [],
  };
  if (ids.length === 0) return result;

  try {
    await acquireSlot();
    await plusvibePut({
      apiKey,
      path: "/account/bulk-update",
      body: { workspace_id: workspaceId, ids, daily_limit: dailyLimit },
    });
    result.sendingStopped = true;
  } catch (err) {
    result.errors.push(`daily limit: ${err instanceof Error ? err.message : "failed"}`);
  }

  try {
    await acquireSlot();
    await plusvibePatch({
      apiKey,
      path: "/account/bulk-update-warmup",
      body: { workspace_id: workspaceId, ids, warmup_status: "ACTIVE" },
    });
    result.warmupStopped = true;
  } catch (err) {
    result.errors.push(`warmup: ${err instanceof Error ? err.message : "failed"}`);
  }

  return result;
}

/** Deletes one inbox. Plusvibe deletes by address, not id. */
export async function deleteInbox(
  apiKey: string,
  workspaceId: string,
  email: string
): Promise<void> {
  await acquireSlot();
  await plusvibePost({
    apiKey,
    path: "/account/delete",
    body: { workspace_id: workspaceId, email },
  });
}
