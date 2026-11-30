import "server-only";

import { randomUUID } from "crypto";
import { promises as fs, mkdirSync, writeFileSync } from "fs";
import path from "path";
import { onShutdownFlush } from "@/lib/jobs/shutdown";
import {
  GoogleSheetsError,
  appendRows,
  batchUpdateCells,
  columnLetter,
  envSpreadsheetId,
  isSheetWritingConfigured,
  quoteTab,
  readTab,
} from "@/lib/google-sheets";
import { COL_DOMAIN, COL_STATUS, COL_TENANT_EMAIL, COL_TENANT_SOURCE } from "@/lib/jobs/azure-warmup-types";
import {
  COL_DOMAIN_HOST,
  TENANT_QUEUE,
  findDomainRow,
  headerIndex,
  matchWorkspaceByClient,
  planGoogleTabWrites,
  planQueueFill,
  planQueueTabWrites,
  type QueueEntry,
} from "@/lib/blocked-domains/sheet-plan";
import { deleteInbox, fetchInboxDays, fetchInboxStats, listInboxes, listWorkspaces, quarantineInboxes, type Inbox } from "@/lib/blocked-domains/api";
import { EARLY_DAY, VERDICT_DAY, add, compare, daysSince, judgeWatch, sumDays, windows, NO_FIGURES, type Figures, type Side } from "@/lib/blocked-inboxes/watch";
import type { Workspace } from "@/lib/plusvibe-types";
import { loadSettings } from "@/lib/blocked-domains/settings";
import { lookupRegistrar } from "@/lib/blocked-domains/registrar";
import { ACCOUNTS_MAX_PAGES, ACCOUNTS_PAGE, assignTag, readInboxPage, resolveTag, unassignTag } from "@/lib/inbox-tags/api";
import { findExisting } from "@/lib/tags/bulk-tags";
import type { InboxLite } from "@/lib/inbox-tags/plan";
import { listTags } from "@/lib/plusvibe-tags";
import { JUDGE_WINDOW_DAYS, describeRemovalRule, judgeInbox, ratesOf, type InboxFigures } from "@/lib/blocked-inboxes/rules";
import { blockingReason, isLastOnDomain, planCancellation, shouldCancel, workspaceCell } from "@/lib/blocked-inboxes/domain-endings";
import { tenantFillEntries } from "@/lib/jobs/blocked-domains";
import { bucketOf } from "@/lib/plusvibe-providers";
import { daysAgo, toApiDate } from "@/lib/format";
import {
  MAX_INBOX_ERRORS,
  MAX_INBOX_HISTORY,
  NO_GOOGLE_TAG,
  type BlockedInboxJob,
  type GoogleStopState,
  type InboxDomainState,
} from "@/lib/jobs/blocked-inboxes-types";
import { domainsTab, generalSettings, googleInboxesToCancelTab, notActiveStatus, tenantsToCancelTab } from "@/lib/general-settings/settings";

// Server-side manager for the inbox-level Blocked Domains automation.
//
// Clay posts the sender inbox it saw bouncing. That inbox — and only that
// inbox — is found, read over its last 14 days and judged on its own tier
// (lib/blocked-inboxes/rules). A blocked inbox is stopped at once, listed on
// 🛑 Google Inboxes to Cancel when it is a Google one, and deleted: straight
// away with Auto-delete on, or when someone confirms.
//
// Driven by a webhook with no browser attached, so like the domain log this is
// one shared log read with the server's own key (PLUSVIBE_API_KEY).

const JOBS_BASE = process.env.JOBS_DIR || path.join(process.cwd(), ".jobs-data");
const RECORDS_DIR = path.join(JOBS_BASE, "blocked-inboxes", "records");
/** What has been done to each domain: the Microsoft deletion count, Not Active, cancellation. */
const DOMAINS_FILE = path.join(JOBS_BASE, "blocked-inboxes", "domains.json");

/**
 * How long a judgement stands. Clay fires on every bounce row, and one inbox
 * can bounce many times a day, so a hit inside this window is only counted. A
 * passed inbox that bounces again after it is judged again on fresh figures.
 * A blocked one is never judged again: it is stopped or gone.
 */
const REJUDGE_AFTER_MS = 24 * 60 * 60 * 1000;
/** Workspace listings and the Domains tab are reused this long across hits. */
const CACHE_MS = 10 * 60 * 1000;
/**
 * How recent a listing must be to decide that a Google inbox is its domain's
 * last. Recent enough to see inboxes added since; not so recent that every
 * blocked Google inbox reads its whole workspace again.
 */
const FRESH_MS = 2 * 60 * 1000;
/**
 * How many inboxes are checked at once; the rest wait in line. Clay can send
 * hundreds in one go, and every Plusvibe call shares one small rate budget:
 * started all together, they only slow each other down until none finishes.
 */
const MAX_RUNS = 3;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** An inbox to check, a confirmed deletion, or a whole domain to cancel (its id is the domain). */
type QueueKind = "run" | "delete" | "cancel" | "google-stop" | "watch";

// One copy of the state per process, however many times Next.js loads this
// module (the start-up hook and the API routes are bundled apart).
interface SharedState {
  records: Map<string, BlockedInboxJob>;
  domains: Map<string, InboxDomainState>;
  /** The log's first read from disk; everyone waits on the same one. */
  loading?: Promise<void>;
  inboxCache: Map<string, { at: number; inboxes: Inbox[] }>;
  sheetCache?: { at: number; grid: string[][] };
  workspaces?: { at: number; list: Workspace[] };
  /** Reads under way, so a burst shares one instead of each starting its own. */
  inflight: Map<string, Promise<unknown>>;
  /** Inboxes waiting their turn, and how many are being checked now. */
  queue: { id: string; kind: QueueKind }[];
  active: number;
  /** Sheet calls go one at a time: they read a tab, then write where it was blank. */
  sheetChain: Promise<void>;
  /** Registrar per domain: one lookup serves all of a domain's inboxes. */
  registrars?: Map<string, Promise<string | null>>;
}
const shared: SharedState = ((globalThis as { __pvBlockedInboxes?: SharedState }).__pvBlockedInboxes ??= {
  records: new Map(),
  domains: new Map(),
  inboxCache: new Map(),
  inflight: new Map(),
  queue: [],
  active: 0,
  sheetChain: Promise.resolve(),
});
const records = shared.records;
const domains = shared.domains;

function serverApiKey(): string | null {
  return process.env.PLUSVIBE_API_KEY?.trim() || null;
}

// --- Persistence -----------------------------------------------------------

/** How far back "was it sending before the last N days" looks. */
const SENDING_LOOKBACK_DAYS = 120;

const fileFor = (id: string) => path.join(RECORDS_DIR, `${id}.json`);

async function persist(id: string) {
  const rec = records.get(id);
  if (!rec) return;
  try {
    await fs.mkdir(RECORDS_DIR, { recursive: true });
    await fs.writeFile(fileFor(id), JSON.stringify(rec), "utf8");
  } catch {
    // best-effort; a failed write must not kill the run
  }
}

onShutdownFlush(() => {
  const live = [...records.values()].filter((r) => r.status === "working" || r.status === "deleting");
  if (live.length === 0) return;
  try {
    mkdirSync(RECORDS_DIR, { recursive: true });
  } catch {
    return;
  }
  for (const rec of live) {
    rec.status = "interrupted";
    rec.updatedAt = Date.now();
    try {
      writeFileSync(fileFor(rec.id), JSON.stringify(rec), "utf8");
    } catch {
      // best-effort
    }
  }
});

/**
 * A run a restart cut off carries on by itself. Nothing irreversible happens
 * before an inbox is blocked, so one cut off before that is simply checked
 * again. One cut off after it is already stopped: it waits for its deletion
 * as usual — and if that deletion had been confirmed, it is carried out.
 */
function resumeAfterRestart(rec: BlockedInboxJob): "run" | "delete" | null {
  const cutOff = rec.status === "queued" || rec.status === "working" || rec.status === "deleting" || rec.status === "interrupted";
  if (!cutOff) return null;
  if (rec.blockedAt === undefined) {
    rec.status = "queued";
    return "run";
  }
  rec.status = "awaiting_confirmation";
  return rec.confirmedAt !== undefined ? "delete" : null;
}

function loadOnce(): Promise<void> {
  return (shared.loading ??= load());
}

async function load() {
  const resume: { rec: BlockedInboxJob; kind: "run" | "delete" }[] = [];
  try {
    await fs.mkdir(RECORDS_DIR, { recursive: true });
    for (const f of await fs.readdir(RECORDS_DIR)) {
      if (!f.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(await fs.readFile(path.join(RECORDS_DIR, f), "utf8")) as BlockedInboxJob;
        rec.errors = Array.isArray(rec.errors) ? rec.errors : [];
        rec.duplicateHits = rec.duplicateHits ?? 0;
        records.set(rec.id, rec);
        const kind = resumeAfterRestart(rec);
        if (kind) resume.push({ rec, kind });
      } catch {
        // skip a corrupt record
      }
    }
  } catch {
    // nothing to load
  }
  try {
    const list = JSON.parse(await fs.readFile(DOMAINS_FILE, "utf8")) as InboxDomainState[];
    for (const d of list) {
      d.cancelling = false; // a cancellation cut off by a restart is not still running
      d.errors = Array.isArray(d.errors) ? d.errors : [];
      domains.set(d.domain, d);
    }
  } catch {
    // First start with domain records: the Microsoft deletions made before
    // they were kept still count towards each domain's cancellation.
    for (const r of records.values()) {
      if (r.provider !== "microsoft" || r.status !== "deleted" || r.cancelledWithDomain) continue;
      const d = domainState(r.domain);
      d.deletedByRules += 1;
      d.provider = "microsoft";
      d.workspaceId = d.workspaceId ?? r.workspaceId;
      d.workspaceName = d.workspaceName ?? r.workspaceName;
    }
    await persistDomains();
  }
  // Oldest first, as they arrived.
  for (const { rec, kind } of resume.sort((a, b) => a.rec.createdAt - b.rec.createdAt)) enqueue(rec.id, kind);
  // A domain cancellation asked for and not finished.
  for (const d of domains.values()) if (d.cancelRequestedAt !== undefined && d.cancelledAt === undefined) enqueue(d.domain, "cancel");
  // A Stop Sending to Google asked for and not finished.
  for (const d of domains.values()) {
    if (d.googleStop && d.googleStop.doneAt === undefined) {
      d.googleStop.running = false;
      enqueue(googleStopId(d.domain), "google-stop");
    }
  }
}

const googleStopId = (domain: string) => `google-stop:${domain}`;
const watchId = (domain: string) => `watch:${domain}`;

/** Loads the log at boot, so runs a deploy cut off carry on with nobody looking. */
export async function bootResume(): Promise<void> {
  await loadOnce();
  void backfillGoogleStops().catch(() => undefined);
  void backfillTenantReasons().catch(() => undefined);
  // Watched domains: a look that came due while the process was down, and
  // then every hour.
  for (const d of domains.values()) if (d.watch) d.watch.running = false;
  enqueueDueWatches();
  const w = globalThis as { __pvWatchTimer?: ReturnType<typeof setInterval> };
  if (!w.__pvWatchTimer) {
    w.__pvWatchTimer = setInterval(enqueueDueWatches, 60 * 60 * 1000);
    w.__pvWatchTimer.unref?.();
  }
  // A registry that didn't answer is asked again later, so a domain's
  // platform is found even when the first lookup failed.
  const g = globalThis as { __pvPlatformBackfill?: ReturnType<typeof setInterval> };
  g.__pvPlatformBackfill ??= setInterval(() => void backfillGoogleStops().catch(() => undefined), 60 * 60 * 1000);
}

/**
 * The platform tag (porkbun, dynadot, … — General Settings) the domain's
 * inboxes carry in Plusvibe, if any: what the domain was bought on.
 */
async function platformFromTags(apiKey: string, places: { workspaceId: string; inboxes: Inbox[] }[]): Promise<string | undefined> {
  const platforms = generalSettings().tags.platform;
  for (const place of places) {
    const tagged = place.inboxes.find((i) => (i.tags ?? []).length > 0);
    if (!tagged) continue;
    try {
      const names = new Map((await listTags(apiKey, place.workspaceId)).map((t) => [t.id, t.name]));
      for (const id of tagged.tags ?? []) {
        // Exact names only: an ending tag (".co") must never pass for a platform ("name.com").
        const name = String(names.get(id) ?? id).trim().toLowerCase();
        const hit = platforms.find((p) => p.name.trim().toLowerCase() === name);
        if (hit) return hit.name;
      }
    } catch {
      // the tag is only a hint here
    }
  }
  return undefined;
}

/**
 * Where a domain was bought: the 📋 Domains sheet's host, else the platform
 * tag on its inboxes, else the registrar on its public record.
 */
async function hostOf(domain: string, fromTags?: () => Promise<string | undefined>): Promise<{ domainHost?: string; registrar?: string }> {
  let domainHost: string | undefined;
  try {
    const grid = await domainsGrid();
    if (grid) {
      const header = grid[0] ?? [];
      const hit = findDomainRow(grid, domain, {
        domain: headerIndex(header, COL_DOMAIN),
        status: headerIndex(header, COL_STATUS),
        tenantEmail: headerIndex(header, COL_TENANT_EMAIL),
        tenantSource: headerIndex(header, COL_TENANT_SOURCE),
        client: headerIndex(header, "Client"),
        domainHost: headerIndex(header, COL_DOMAIN_HOST),
      });
      domainHost = hit.row?.domainHost || undefined;
    }
  } catch {
    // the sheet is only a hint here
  }
  if (domainHost) return { domainHost };
  const tagged = fromTags ? await fromTags().catch(() => undefined) : undefined;
  if (tagged) return { domainHost: tagged };
  const registrar = (await registrarOf(domain)) ?? undefined;
  return registrar ? { registrar } : {};
}

/** Stop Sending to Google domains tagged before their platform was kept: looked up once, for Stats. */
async function backfillGoogleStops() {
  // Whole-domain blocks from before the platform was kept on them.
  for (const d of domains.values()) {
    if (d.cancelledAt === undefined || d.domainHost || d.registrar) continue;
    const apiKey = serverApiKey();
    Object.assign(
      d,
      await hostOf(d.domain, apiKey ? async () => platformFromTags(apiKey, await inboxesOnDomain(apiKey, d.domain, Date.now() - CACHE_MS)) : undefined)
    );
    await persistDomains();
  }
  for (const d of domains.values()) {
    const g = d.googleStop;
    if (!g || g.doneAt === undefined || g.domainHost || g.registrar) continue;
    Object.assign(g, await hostOf(d.domain));
    await persistDomains();
  }
}

// --- The line --------------------------------------------------------------

/** How long one run may hold its place in line. Far beyond a normal run. */
const RUN_LIMIT_MS = 10 * 60 * 1000;

async function timedOut(id: string, kind: QueueKind) {
  if (kind === "google-stop") {
    const d = domains.get(id.slice("google-stop:".length));
    if (d?.googleStop?.running) {
      d.googleStop.running = false;
      d.googleStop.errors.push(`Tagging took over ${RUN_LIMIT_MS / 60000} minutes; the line moved on without it. The next YES row tags it again.`);
      d.googleStop.doneAt = Date.now();
      await persistDomains();
    }
    return;
  }
  if (kind === "watch") {
    const d = domains.get(id.slice("watch:".length));
    if (d?.watch?.running) {
      d.watch.running = false;
      watchError(d.watch, `Reading its figures took over ${RUN_LIMIT_MS / 60000} minutes; it is tried again within the hour.`);
      await persistDomains();
    }
    return;
  }
  if (kind === "cancel") {
    const d = domains.get(id);
    if (d?.cancelling) domainError(d, `Blocking ${id} has taken over ${RUN_LIMIT_MS / 60000} minutes; the line moved on without it.`);
    await persistDomains();
    return;
  }
  const rec = records.get(id);
  if (!rec || (rec.status !== "working" && rec.status !== "deleting")) return;
  rec.status = rec.status === "deleting" ? "awaiting_confirmation" : "error";
  pushError(rec, `Took over ${RUN_LIMIT_MS / 60000} minutes, so it was stopped waiting on. Remove it to have the next bounce checked again.`);
  rec.updatedAt = Date.now();
  await persist(id);
}

function enqueue(id: string, kind: QueueKind) {
  if (shared.queue.some((q) => q.id === id)) return;
  // A whole domain goes ahead of single inboxes: there are few of them, and
  // each stops every inbox it covers at once.
  if (kind === "cancel" || kind === "google-stop") shared.queue.unshift({ id, kind });
  else shared.queue.push({ id, kind });
  pump();
}

function pump() {
  while (shared.active < MAX_RUNS && shared.queue.length > 0) {
    const next = shared.queue.shift()!;
    shared.active += 1;
    const task =
      next.kind === "run"
        ? runInbox(next.id)
        : next.kind === "delete"
          ? runDelete(next.id)
          : next.kind === "google-stop"
            ? stopSendingToGoogle(next.id.slice("google-stop:".length))
            : next.kind === "watch"
              ? runWatch(next.id.slice("watch:".length))
              : cancelDomain(next.id);
    // A run that outlasts its limit gives its place up, so one that hangs
    // can't hold the line; it is marked, and still finishes if it ever does.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        void timedOut(next.id, next.kind);
        resolve();
      }, RUN_LIMIT_MS);
    });
    void Promise.race([task.catch(() => undefined), limit]).finally(() => {
      if (timer) clearTimeout(timer);
      shared.active -= 1;
      pump();
    });
  }
}

/** One read at a time per key: callers arriving while it runs get the same answer. */
function once<T>(key: string, make: () => Promise<T>): Promise<T> {
  const running = shared.inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const p = make().finally(() => shared.inflight.delete(key));
  shared.inflight.set(key, p);
  return p;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Every sheet call, one after another, and tried again when Google says to
 * slow down. One at a time because the cancel tabs are filled by reading them
 * and writing to the first blank row: two at once would pick the same row.
 */
function withSheet<T>(fn: () => Promise<T>): Promise<T> {
  const run = shared.sheetChain.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const busy = err instanceof GoogleSheetsError && (err.status === 429 || err.status >= 500);
        if (!busy || attempt >= 5) throw err;
        await sleep(2000 * 2 ** attempt);
      }
    }
  });
  shared.sheetChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function domainState(domain: string): InboxDomainState {
  let d = domains.get(domain);
  if (!d) {
    d = { domain, deletedByRules: 0, errors: [], updatedAt: Date.now() };
    domains.set(domain, d);
  }
  return d;
}

async function persistDomains() {
  try {
    await fs.mkdir(path.dirname(DOMAINS_FILE), { recursive: true });
    const tmp = `${DOMAINS_FILE}.tmp`;
    await fs.writeFile(tmp, JSON.stringify([...domains.values()]), "utf8");
    await fs.rename(tmp, DOMAINS_FILE);
  } catch {
    // best-effort, like the records
  }
}

function domainError(d: InboxDomainState, text: string) {
  if (d.errors.length < MAX_INBOX_ERRORS) d.errors.push(text);
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : "Unknown error";
}

function pushError(rec: BlockedInboxJob, text: string) {
  if (rec.errors.length < MAX_INBOX_ERRORS) rec.errors.push(text);
}

export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const e = input.trim().toLowerCase().replace(/^mailto:/, "");
  return EMAIL_RE.test(e) ? e : null;
}

// --- Intake ----------------------------------------------------------------

export type InboxIntakeResult =
  | { outcome: "accepted"; job: BlockedInboxJob }
  | { outcome: "duplicate"; job: BlockedInboxJob }
  | { outcome: "invalid"; reason: string };

/** Whether a new hit for an inbox is only counted, rather than run. */
function standsAsIs(rec: BlockedInboxJob, now: number): boolean {
  if (rec.status === "queued" || rec.status === "working" || rec.status === "deleting") return true;
  if (rec.blockedAt !== undefined) return true;
  // Removed from Home: the next bounce is judged afresh.
  if (rec.hiddenAt !== undefined) return false;
  return now - (rec.judgedAt ?? rec.createdAt) < REJUDGE_AFTER_MS;
}

export async function intakeInbox(args: { email: unknown; bounceReason?: string; source?: string }): Promise<InboxIntakeResult> {
  await loadOnce();
  const email = normalizeEmail(args.email);
  if (!email) return { outcome: "invalid", reason: `"${String(args.email ?? "")}" is not an email address` };
  const now = Date.now();

  const existing = [...records.values()].filter((r) => r.email === email).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (existing && standsAsIs(existing, now)) {
    existing.duplicateHits += 1;
    existing.lastDuplicateAt = now;
    existing.updatedAt = now;
    await persist(existing.id);
    return { outcome: "duplicate", job: existing };
  }

  let rec: BlockedInboxJob;
  if (existing) {
    // Judged before and not blocked: judged again on fresh figures, on the
    // same record, keeping what it said last time.
    rec = existing;
    backInLine(rec, now);
    if (args.bounceReason) rec.bounceReason = args.bounceReason.slice(0, 500);
  } else {
    rec = {
      id: randomUUID(),
      email,
      domain: email.slice(email.lastIndexOf("@") + 1),
      status: "queued",
      createdAt: now,
      updatedAt: now,
      source: args.source || "clay",
      bounceReason: args.bounceReason?.slice(0, 500) || undefined,
      duplicateHits: 0,
      errors: [],
    };
    records.set(rec.id, rec);
  }
  await persist(rec.id);
  enqueue(rec.id, "run");
  return { outcome: "accepted", job: rec };
}

/** A record judged before, put back in line: what it said last time goes into its history. */
function backInLine(rec: BlockedInboxJob, now: number) {
  if (rec.verdict && rec.figures && rec.rates && rec.judgedAt) {
    rec.history = [
      { at: rec.judgedAt, verdict: rec.verdict, sent: rec.figures.sent, bounceRate: rec.rates.bounceRate, oooReplyRate: rec.rates.oooReplyRate },
      ...(rec.history ?? []),
    ].slice(0, MAX_INBOX_HISTORY);
  }
  rec.status = "queued";
  rec.hiddenAt = undefined;
  rec.errors = [];
  rec.overruled = undefined;
  rec.reasons = undefined;
  rec.humanFigures = undefined;
  rec.humanRates = undefined;
  rec.sendingLongEnough = undefined;
  rec.updatedAt = now;
}

// --- Finding the inbox -------------------------------------------------------

async function domainsGrid(): Promise<string[][] | null> {
  const sheetId = envSpreadsheetId();
  if (!sheetId) return null;
  const c = shared.sheetCache;
  if (c && Date.now() - c.at < CACHE_MS) return c.grid;
  return once("sheet:domains", () =>
    withSheet(async () => {
      const grid = await readTab(sheetId, domainsTab());
      shared.sheetCache = { at: Date.now(), grid };
      return grid;
    })
  );
}

async function workspaceList(apiKey: string): Promise<Workspace[]> {
  const c = shared.workspaces;
  if (c && Date.now() - c.at < CACHE_MS) return c.list;
  return once("workspaces", async () => {
    const list = await listWorkspaces(apiKey);
    shared.workspaces = { at: Date.now(), list };
    return list;
  });
}

/**
 * A workspace's inboxes, as read at `readSince` or later: the cached listing
 * when it is that recent, a read already under way when that started late
 * enough, and otherwise a new read.
 */
async function workspaceInboxes(apiKey: string, workspaceId: string, readSince = Date.now() - CACHE_MS): Promise<Inbox[]> {
  const c = shared.inboxCache.get(workspaceId);
  if (c && c.at >= readSince) return c.inboxes;
  const key = `inboxes:${workspaceId}`;
  const running = shared.inflight.get(key) as (Promise<Inbox[]> & { startedAt?: number }) | undefined;
  if (running && (running.startedAt ?? 0) >= readSince) return running;
  const startedAt = Date.now();
  const p: Promise<Inbox[]> & { startedAt?: number } = listInboxes(apiKey, workspaceId).then((inboxes) => {
    shared.inboxCache.set(workspaceId, { at: startedAt, inboxes });
    return inboxes;
  });
  p.startedAt = startedAt;
  shared.inflight.set(key, p);
  void p.finally(() => {
    if (shared.inflight.get(key) === p) shared.inflight.delete(key);
  }).catch(() => undefined);
  return p;
}

/**
 * The inbox, and the workspace it is in. The Domains sheet's Client column
 * points at the workspace when it can; otherwise every workspace is looked
 * through. Workspace listings are shared and reused for a few minutes, since
 * Clay sends inboxes in bursts — sometimes hundreds at once.
 *
 * `arrivedAt` is when the hit came in. An inbox missing from a listing read
 * before then may be newer than the listing, so that workspace is read again;
 * one missing from a listing read after it is simply not there. That keeps a
 * burst of already-deleted inboxes to one fresh read, not one each.
 */
async function locate(
  apiKey: string,
  rec: BlockedInboxJob,
  arrivedAt: number
): Promise<{ workspaceId: string; workspaceName: string; inbox: Inbox } | null> {
  const workspaces = await workspaceList(apiKey);
  let hinted: string | null = null;
  try {
    const grid = await domainsGrid();
    if (grid) {
      const header = grid[0] ?? [];
      const hit = findDomainRow(grid, rec.domain, {
        domain: headerIndex(header, COL_DOMAIN),
        status: headerIndex(header, COL_STATUS),
        tenantEmail: headerIndex(header, COL_TENANT_EMAIL),
        tenantSource: headerIndex(header, COL_TENANT_SOURCE),
        client: headerIndex(header, "Client"),
        domainHost: headerIndex(header, COL_DOMAIN_HOST),
      });
      if (hit.row) {
        rec.client = hit.row.client || undefined;
        rec.domainHost = hit.row.domainHost || undefined;
        rec.tenantSource = hit.row.tenantSource || undefined;
        if (rec.client) hinted = matchWorkspaceByClient(rec.client, workspaces);
      }
    }
  } catch (err) {
    pushError(rec, `Could not read the Domains sheet for a workspace hint: ${msg(err)}`);
  }

  const order = hinted ? [hinted, ...workspaces.map((w) => w._id).filter((id) => id !== hinted)] : workspaces.map((w) => w._id);
  const find = (inboxes: Inbox[]) => inboxes.find((i) => i.email.trim().toLowerCase() === rec.email);
  const nameOf = (wsId: string) => workspaces.find((w) => w._id === wsId)?.name ?? "";
  // The workspace the sheet points at first; failing that, the rest all at
  // once. Each page waits on Plusvibe's answer, so reading them side by side
  // (still inside the shared rate limit) is several times faster than one
  // after another.
  const search = async (ids: string[], readSince?: number) => {
    const lists = await Promise.all(ids.map((wsId) => workspaceInboxes(apiKey, wsId, readSince)));
    const i = lists.findIndex((l) => !!find(l));
    return i < 0 ? null : { workspaceId: ids[i], workspaceName: nameOf(ids[i]), inbox: find(lists[i])! };
  };
  if (hinted) {
    const hit = await search([hinted]);
    if (hit) return hit;
  }
  const hit = await search(order.filter((id) => id !== hinted));
  if (hit) return hit;
  // Not in any listing — but a listing read before the hit arrived may
  // predate the inbox, so those workspaces are read again before giving up.
  const stale = order.filter((wsId) => (shared.inboxCache.get(wsId)?.at ?? 0) < arrivedAt);
  if (stale.length > 0) {
    const again = await search(stale, arrivedAt);
    if (again) return again;
  }
  return null;
}

function registrarOf(domain: string): Promise<string | null> {
  const cache = (shared.registrars ??= new Map());
  let p = cache.get(domain);
  if (!p) {
    p = lookupRegistrar(domain);
    cache.set(domain, p);
  }
  return p;
}

// --- The run -----------------------------------------------------------------

async function runInbox(id: string) {
  const rec = records.get(id);
  // Removed while it waited, or already handled some other way.
  if (!rec || rec.status !== "queued") return;
  const arrivedAt = rec.updatedAt;
  rec.status = "working";
  rec.updatedAt = Date.now();
  const apiKey = serverApiKey();
  if (!apiKey) {
    rec.status = "error";
    pushError(rec, "PLUSVIBE_API_KEY is not set on the server, so there is no key to find the inbox with.");
    await persist(id);
    return;
  }

  try {
    // 1. Find it.
    const found = await locate(apiKey, rec, arrivedAt);
    if (!found) {
      rec.status = "not_found";
      rec.judgedAt = Date.now();
      pushError(rec, `${rec.email} is not in any workspace — it may already be deleted. Nothing was done.`);
      rec.updatedAt = Date.now();
      await persist(id);
      return;
    }
    rec.workspaceId = found.workspaceId;
    rec.workspaceName = found.workspaceName;
    rec.accountId = found.inbox.id;
    rec.providerRaw = found.inbox.provider;
    rec.provider = bucketOf(found.inbox.provider);
    if (!rec.domainHost && !rec.registrar) rec.registrar = (await registrarOf(rec.domain)) ?? undefined;
    await persist(id);

    // 2. Its figures, on the rule as saved on the Settings tab: the OOO
    //    window, the human reply window, and whether it was already sending
    //    before the last N days.
    const settings = await loadSettings();
    const rule = settings.removalRule;
    const lastDays = (n: number) => ({ start: toApiDate(daysAgo(n - 1)), end: toApiDate(new Date()) });
    const read = async (range: { start: string; end: string }) => {
      const { rows, errors } = await fetchInboxStats(apiKey, found.workspaceId, [found.inbox], range);
      const row = rows.find((r) => r.id === found.inbox.id || r.email === rec.email) ?? rows[0];
      const figures: InboxFigures | null = row
        ? { sent: row.sent, bounces: row.bounces ?? 0, contacted: row.contacted, replies: row.replies, oooReplies: row.oooReplies }
        : null;
      return { figures, errors };
    };
    const window = lastDays(rule.oooDays);
    rec.window = window;
    const ooo = await read(window);
    if (!ooo.figures) {
      // Deleting on no figures would be deleting on a guess.
      rec.status = "error";
      rec.judgedAt = Date.now();
      for (const e of ooo.errors) pushError(rec, e);
      pushError(rec, `Could not read ${rec.email}'s last ${rule.oooDays} days, so it was not judged and nothing was done.`);
      rec.updatedAt = Date.now();
      await persist(id);
      return;
    }
    rec.figures = ooo.figures;
    // The human reply window, unless it is the same days.
    const humanWindow = lastDays(rule.humanDays);
    const human = rule.humanDays === rule.oooDays ? ooo : await read(humanWindow);
    // Sending long enough: any sends in the 120 days before the last N. No
    // figures there with no error means nothing was sent; an error means it
    // can't be told — and either way the inbox is kept on that half of the rule.
    let sendingLongEnough: boolean | null = true;
    if (rule.minSendingDays > 0) {
      const before = await read({ start: toApiDate(daysAgo(rule.minSendingDays + SENDING_LOOKBACK_DAYS)), end: toApiDate(daysAgo(rule.minSendingDays)) });
      sendingLongEnough = before.figures ? before.figures.sent > 0 : before.errors.length > 0 ? null : false;
    }

    // 3. Judge it.
    const j = judgeInbox(rec.provider, { ooo: ooo.figures, human: human.figures, sendingLongEnough }, rule);
    rec.removalRule = { ...rule };
    rec.rates = j.rates;
    rec.humanWindow = humanWindow;
    rec.humanFigures = human.figures ?? undefined;
    rec.humanRates = j.humanRates;
    rec.sendingLongEnough = rule.minSendingDays > 0 ? sendingLongEnough : undefined;
    rec.verdict = j.verdict;
    rec.tier = undefined;
    rec.rule = describeRemovalRule(rule);
    rec.reasons = j.reasons;
    rec.overruled = j.kept ?? j.notJudged;
    rec.judgedAt = Date.now();
    if (j.verdict !== "block") {
      rec.status = j.verdict === "untouched" ? "untouched" : "passed";
      rec.updatedAt = Date.now();
      await persist(id);
      return;
    }

    // 4. Blocked: stop it now — reversible, so it doesn't wait for anyone.
    rec.blockedAt = Date.now();
    try {
      const q = await quarantineInboxes(apiKey, found.workspaceId, [found.inbox.id]);
      rec.sendingStopped = q.sendingStopped;
      rec.warmupStopped = q.warmupStopped;
      for (const e of q.errors) pushError(rec, `Could not stop ${e}`);
    } catch (err) {
      pushError(rec, `Could not stop sending and warmup: ${msg(err)}`);
    }
    await persist(id);

    // A Google inbox is its own seat, so it goes on the cancel list — and
    // when it was the last one on its domain, the domain is finished too.
    if (rec.provider === "google") {
      await listOnGoogleCancel(rec);
      await endGoogleDomainIfLast(apiKey, rec);
    }

    // 5. Delete — now, or when someone confirms.
    if (settings.autoDelete) {
      rec.autoDeleted = true;
      rec.confirmedAt = Date.now();
      await persist(id);
      await runDelete(id);
    } else {
      rec.status = "awaiting_confirmation";
      rec.updatedAt = Date.now();
      await persist(id);
    }
  } catch (err) {
    rec.status = "error";
    pushError(rec, msg(err));
    rec.updatedAt = Date.now();
    await persist(id);
  }
}

/** Lists a burned Google inbox on 🛑 Google Inboxes to Cancel, once. */
async function listOnGoogleCancel(rec: BlockedInboxJob) {
  const sheetId = envSpreadsheetId();
  if (!sheetId || !isSheetWritingConfigured()) {
    rec.googleCancel = { listed: false, error: "The sheet isn't set up for writing, so it was not listed." };
    pushError(rec, `${rec.email} was not listed on "${googleInboxesToCancelTab()}": the sheet isn't set up for writing.`);
    return;
  }
  try {
    await withSheet(async () => {
      const grid = await readTab(sheetId, googleInboxesToCancelTab());
      const plan = planGoogleTabWrites(grid, [rec.email], rec.tenantSource ?? "");
      if (plan.problem) {
        rec.googleCancel = { listed: false, error: plan.problem };
        pushError(rec, plan.problem);
        return;
      }
      if (plan.updates.length > 0) {
        await batchUpdateCells(
          sheetId,
          plan.updates.map((u) => ({ range: `${quoteTab(googleInboxesToCancelTab())}!${columnLetter(u.column)}${u.row}`, value: u.value }))
        );
      }
      if (plan.append.length > 0) await appendRows(sheetId, googleInboxesToCancelTab(), plan.append);
      rec.googleCancel = { listed: true, alreadyThere: plan.already.length > 0 && plan.queued.length === 0 && plan.moved.length === 0 };
    });
  } catch (err) {
    rec.googleCancel = { listed: false, error: msg(err) };
    pushError(rec, `Could not list ${rec.email} on "${googleInboxesToCancelTab()}": ${msg(err)}`);
  }
}

async function runDelete(id: string) {
  const rec = records.get(id);
  if (!rec || !rec.workspaceId) return;
  const apiKey = serverApiKey();
  if (!apiKey) {
    pushError(rec, "PLUSVIBE_API_KEY is not set on the server, so the inbox could not be deleted.");
    await persist(id);
    return;
  }
  rec.status = "deleting";
  await persist(id);
  try {
    await deleteInbox(apiKey, rec.workspaceId, rec.email);
    rec.deletedAt = Date.now();
    rec.status = "deleted";
    // Out of the cached listing too — rather than dropping the listing, which
    // would have the next inbox read the whole workspace again.
    const c = shared.inboxCache.get(rec.workspaceId);
    if (c) c.inboxes = c.inboxes.filter((i) => i.email.trim().toLowerCase() !== rec.email);
  } catch (err) {
    rec.status = "awaiting_confirmation";
    pushError(rec, `Could not delete ${rec.email}: ${msg(err)}. It is still stopped; try again.`);
  }
  rec.updatedAt = Date.now();
  await persist(id);

  // Every Microsoft inbox the rules delete counts towards its domain's
  // cancellation. The cancellation's own deletions don't: by then the domain
  // is already cancelled.
  if (rec.status === "deleted" && rec.provider === "microsoft" && !rec.cancelledWithDomain) {
    const d = domainState(rec.domain);
    d.deletedByRules += 1;
    d.provider = "microsoft";
    d.workspaceId = rec.workspaceId;
    d.workspaceName = rec.workspaceName ?? d.workspaceName;
    d.updatedAt = Date.now();
    await persistDomains();
    const settings = await loadSettings();
    if (shouldCancel(d, settings.cancelAfterDeleted) && d.cancelRequestedAt === undefined) {
      d.cancelReason = "deleted-count";
      d.cancelRequestedAt = Date.now();
      await persistDomains();
      enqueue(rec.domain, "cancel");
    }
  }
}

// --- Domain endings -----------------------------------------------------------

/** Emails on a domain this automation has already blocked (stopped or deleted). */
function blockedOn(domain: string, except?: string): string[] {
  return [...records.values()].filter((r) => r.domain === domain && r.blockedAt !== undefined && r.email !== except).map((r) => r.email);
}

/**
 * Google: once the inbox just blocked is the last one standing on its domain,
 * the domain goes Not Active in 📋 Domains.
 */
async function endGoogleDomainIfLast(apiKey: string, rec: BlockedInboxJob) {
  if (!rec.workspaceId) return;
  try {
    const onDomain = (await workspaceInboxes(apiKey, rec.workspaceId, Date.now() - FRESH_MS))
      .map((i) => i.email.trim().toLowerCase())
      .filter((e) => e.endsWith(`@${rec.domain}`));
    if (!isLastOnDomain(onDomain, rec.email, blockedOn(rec.domain, rec.email))) return;
    rec.lastOnDomain = true;
    const d = domainState(rec.domain);
    d.provider = "google";
    d.workspaceId = rec.workspaceId;
    d.workspaceName = rec.workspaceName ?? d.workspaceName;
    const r = await setDomainNotActive(rec.domain);
    if (r.error) {
      domainError(d, r.error);
      pushError(rec, `This was the last inbox on ${rec.domain}, but it could not be set Not Active: ${r.error}`);
    } else {
      d.notActiveAt = Date.now();
      d.notActiveReason = "last-google-inbox";
      d.lastInboxEmail = rec.email;
      d.previousStatus = r.previousStatus;
    }
    d.updatedAt = Date.now();
    await persistDomains();
    await persist(rec.id);
  } catch (err) {
    pushError(rec, `Could not check whether this was the last inbox on ${rec.domain}: ${msg(err)}`);
  }
}

/** The domain's row in 📋 Domains, set to Not Active. Reports the tenant it names. */
async function setDomainNotActive(
  domain: string
): Promise<{ error?: string; previousStatus?: string; tenantEmail?: string; tenantSource?: string }> {
  const sheetId = envSpreadsheetId();
  if (!sheetId || !isSheetWritingConfigured()) return { error: "the sheet isn't set up for writing" };
  return withSheet(() => writeNotActive(sheetId, domain));
}

async function writeNotActive(
  sheetId: string,
  domain: string
): Promise<{ error?: string; previousStatus?: string; tenantEmail?: string; tenantSource?: string }> {
  const grid = await readTab(sheetId, domainsTab());
  shared.sheetCache = { at: Date.now(), grid };
  const header = grid[0] ?? [];
  const iStatus = headerIndex(header, COL_STATUS);
  const hit = findDomainRow(grid, domain, {
    domain: headerIndex(header, COL_DOMAIN),
    status: iStatus,
    tenantEmail: headerIndex(header, COL_TENANT_EMAIL),
    tenantSource: headerIndex(header, COL_TENANT_SOURCE),
    client: headerIndex(header, "Client"),
    domainHost: headerIndex(header, COL_DOMAIN_HOST),
  });
  if (!hit.row) return { error: `${domain} isn't in the "${domainsTab()}" tab` };
  if (iStatus < 0) return { error: `the "${domainsTab()}" tab has no ${COL_STATUS} column` };
  await batchUpdateCells(sheetId, [
    { range: `${quoteTab(domainsTab())}!${columnLetter(iStatus)}${hit.row.rowNumber}`, value: notActiveStatus() },
  ]);
  return {
    previousStatus: hit.row.currentStatus,
    tenantEmail: hit.row.tenantEmail || undefined,
    tenantSource: hit.row.tenantSource || undefined,
  };
}

/**
 * The domain and its tenant onto 🚯 Tenants to Cancel, once — with why it was
 * blocked and the Plusvibe workspace its inboxes were in, where the tab has
 * a column for them.
 */
async function queueTenant(entry: QueueEntry): Promise<{ queued: boolean; already: boolean; error?: string }> {
  const sheetId = envSpreadsheetId();
  if (!sheetId || !isSheetWritingConfigured()) return { queued: false, already: false, error: "the sheet isn't set up for writing" };
  return withSheet(() => writeTenant(sheetId, entry));
}

async function writeTenant(sheetId: string, entry: QueueEntry): Promise<{ queued: boolean; already: boolean; error?: string }> {
  const grid = await readTab(sheetId, tenantsToCancelTab());
  const plan = planQueueTabWrites(grid, [entry], TENANT_QUEUE);
  if (plan.problem) return { queued: false, already: false, error: plan.problem };
  // A tenant already listed still has its blank reason and workspace filled.
  if (plan.updates.length > 0) {
    await batchUpdateCells(
      sheetId,
      plan.updates.map((u) => ({ range: `${quoteTab(tenantsToCancelTab())}!${columnLetter(u.column)}${u.row}`, value: u.value }))
    );
  }
  if (plan.already.length > 0) return { queued: false, already: true };
  if (plan.append.length > 0) await appendRows(sheetId, tenantsToCancelTab(), plan.append);
  return { queued: true, already: false };
}

/** The Plusvibe workspaces a domain's inboxes are or were in, as the sheet shows them. */
function workspacesOf(d: InboxDomainState, places: { workspaceName: string }[] = []): string {
  return workspaceCell([
    ...places.map((p) => p.workspaceName),
    d.workspaceName,
    ...[...records.values()].filter((r) => r.domain === d.domain).map((r) => r.workspaceName),
  ]);
}

/**
 * Tenants queued before 🚯 Tenants to Cancel had a Blocking Reason and a
 * Plusvibe Workspace column: the blank cells of their rows are filled from
 * the log. Only rows still on the tab, and only cells that are blank.
 */
async function backfillTenantReasons(): Promise<void> {
  const sheetId = envSpreadsheetId();
  if (!sheetId || !isSheetWritingConfigured()) return;
  const entries: QueueEntry[] = [];
  for (const d of domains.values()) {
    if (!d.tenantEmail || d.cancelledAt === undefined) continue;
    entries.push({ key: d.tenantEmail, source: "", domain: d.domain, reason: blockingReason(d), workspace: workspacesOf(d) });
  }
  // The domains the older, domain-level automation wrote off.
  entries.push(...(await tenantFillEntries()));
  if (entries.length === 0) return;
  await withSheet(async () => {
    const plan = planQueueFill(await readTab(sheetId, tenantsToCancelTab()), entries, TENANT_QUEUE);
    if (plan.updates.length === 0) return;
    await batchUpdateCells(
      sheetId,
      plan.updates.map((u) => ({ range: `${quoteTab(tenantsToCancelTab())}!${columnLetter(u.column)}${u.row}`, value: u.value }))
    );
  });
}

const DOMAIN_RE = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export type TenantBlockResult =
  | { outcome: "accepted"; domain: string }
  | { outcome: "duplicate"; domain: string; state: InboxDomainState }
  | { outcome: "invalid"; reason: string };

/**
 * Clay's Tenant Block column said YES: the whole domain goes. Taken from the
 * inbox Clay sent (or a bare domain), and asked for once — a domain already
 * cancelled, or waiting to be, only counts the hit.
 */
export async function intakeTenantBlock(args: {
  email?: unknown;
  domain?: unknown;
  source?: string;
  /** The Clay column that said YES. Both block the whole domain the same way. */
  column?: "domain-blocked" | "tenant-block";
}): Promise<TenantBlockResult> {
  await loadOnce();
  const email = args.email === undefined ? null : normalizeEmail(args.email);
  const raw = email ? email.slice(email.lastIndexOf("@") + 1) : typeof args.domain === "string" ? args.domain : "";
  const domain = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  if (!DOMAIN_RE.test(domain)) {
    return { outcome: "invalid", reason: `"${String(args.email ?? args.domain ?? "")}" is neither an email address nor a domain` };
  }
  const d = domainState(domain);
  if (d.cancelledAt !== undefined || d.cancelling || d.cancelRequestedAt !== undefined) {
    d.tenantBlockHits = (d.tenantBlockHits ?? 0) + 1;
    d.updatedAt = Date.now();
    await persistDomains();
    return { outcome: "duplicate", domain, state: d };
  }
  d.cancelReason = "tenant-block";
  d.blockColumn = args.column ?? "tenant-block";
  d.cancelRequestedAt = Date.now();
  d.tenantBlockEmail = email ?? undefined;
  d.tenantBlockSource = args.source || "clay";
  d.tenantBlockHits = 0;
  d.updatedAt = Date.now();
  await persistDomains();
  enqueue(domain, "cancel");
  return { outcome: "accepted", domain };
}

// --- Watching a listed domain -------------------------------------------------
//
// Clay's Domain Blocked no longer removes anything. The domain is watched:
// its figures from before the listing are kept, and it is looked at again 14
// and 28 days later (lib/blocked-inboxes/watch). "Affected" is a flag for a
// person; removing it is their click.

export type WatchResult =
  | { outcome: "accepted"; domain: string }
  | { outcome: "duplicate"; domain: string; state: InboxDomainState }
  | { outcome: "invalid"; reason: string };

function watchError(w: NonNullable<InboxDomainState["watch"]>, text: string) {
  if (w.errors.length < MAX_INBOX_ERRORS) w.errors.push(text);
}

export async function intakeWatch(args: { email?: unknown; domain?: unknown; source?: string }): Promise<WatchResult> {
  await loadOnce();
  const email = args.email === undefined ? null : normalizeEmail(args.email);
  const raw = email ? email.slice(email.lastIndexOf("@") + 1) : typeof args.domain === "string" ? args.domain : "";
  const domain = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  if (!DOMAIN_RE.test(domain)) {
    return { outcome: "invalid", reason: `"${String(args.email ?? args.domain ?? "")}" is neither an email address nor a domain` };
  }
  const d = domainState(domain);
  // Already blocked as a whole, or already watched: only counted.
  if (d.cancelledAt !== undefined || d.cancelling || d.cancelRequestedAt !== undefined) {
    d.tenantBlockHits = (d.tenantBlockHits ?? 0) + 1;
    d.updatedAt = Date.now();
    await persistDomains();
    return { outcome: "duplicate", domain, state: d };
  }
  if (d.watch) {
    d.watch.hits += 1;
    d.updatedAt = Date.now();
    await persistDomains();
    return { outcome: "duplicate", domain, state: d };
  }
  d.watch = { listedAt: Date.now(), source: args.source || "clay", email: email ?? undefined, hits: 0, checks: [], errors: [] };
  d.updatedAt = Date.now();
  await persistDomains();
  enqueue(watchId(domain), "watch");
  return { outcome: "accepted", domain };
}

/** Whether a watched domain is due a look: no baseline yet, or an early or verdict day it hasn't had. */
function watchDue(w: NonNullable<InboxDomainState["watch"]>, now: number): boolean {
  if (w.running || w.decision) return false;
  // No baseline yet (the first read failed): tried again, at most hourly.
  if (!w.before) return w.lastCheckAt === undefined || now - w.lastCheckAt > 60 * 60 * 1000;
  const day = daysSince(w.listedAt, now);
  const lastDay = w.checks.length > 0 ? w.checks[w.checks.length - 1].day : -1;
  return (day >= VERDICT_DAY && lastDay < VERDICT_DAY) || (day >= EARLY_DAY && lastDay < EARLY_DAY);
}

function enqueueDueWatches() {
  const now = Date.now();
  for (const d of domains.values()) if (d.watch && d.cancelledAt === undefined && watchDue(d.watch, now)) enqueue(watchId(d.domain), "watch");
}

/**
 * One look at a watched domain: where its inboxes are, its figures before
 * the listing (kept from the first look) and since, against the rest of its
 * workspace on the same provider.
 */
async function runWatch(domain: string, manual = false): Promise<void> {
  await loadOnce();
  const d = domainState(domain);
  const w = d.watch;
  if (!w || w.running) return;
  w.running = true;
  await persistDomains();
  const apiKey = serverApiKey();
  const now = Date.now();
  try {
    if (!apiKey) throw new Error("PLUSVIBE_API_KEY is not set on the server");
    const places = await inboxesOnDomain(apiKey, domain, now - CACHE_MS);
    if (places.length === 0) throw new Error(`no inboxes on ${domain} were found in any workspace`);
    // Judged where most of its inboxes are, on the provider most of them use.
    const place = [...places].sort((a, b) => b.inboxes.length - a.inboxes.length)[0];
    const counts = { google: 0, microsoft: 0, other: 0 };
    for (const i of place.inboxes) counts[bucketOf(i.provider)] += 1;
    const provider = (Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]) as keyof typeof counts;
    w.provider = provider;
    w.inboxes = places.reduce((n, p) => n + p.inboxes.length, 0);
    w.workspaceId = place.workspaceId;
    w.workspaceName = place.workspaceName;
    d.workspaceId = d.workspaceId ?? place.workspaceId;
    d.workspaceName = d.workspaceName ?? place.workspaceName;
    d.provider = d.provider ?? provider;
    if (!d.domainHost && !d.registrar) Object.assign(d, await hostOf(domain, () => platformFromTags(apiKey, places)));

    const today = toApiDate(new Date(now));
    const listed = toApiDate(new Date(w.listedAt));
    const win = windows(listed, today);
    const all = (await workspaceInboxes(apiKey, place.workspaceId, now - CACHE_MS)).filter((i) => bucketOf(i.provider) === provider);
    const days = await fetchInboxDays(apiKey, place.workspaceId, all, { start: win.before.start, end: today });
    const onDomain = new Set(place.inboxes.map((i) => i.id));
    const sideOf = (range: { start: string; end: string }): Side => {
      let dom: Figures = NO_FIGURES;
      let rest: Figures = NO_FIGURES;
      for (const r of days) {
        const f = sumDays(r.days.map((x) => ({ ...x })), range.start, range.end);
        if (onDomain.has(r.id) || r.email.endsWith(`@${domain}`)) dom = add(dom, f);
        else rest = add(rest, f);
      }
      return { ...range, domain: dom, workspace: rest };
    };
    // The before side is kept from the first look: later, inboxes may be gone.
    if (!w.before) w.before = sideOf(win.before);
    const day = daysSince(w.listedAt, now);
    if (day >= 1) {
      const after = sideOf(win.after);
      const c = compare(w.before, after);
      w.checks = [...w.checks, { at: now, day, after, change: c.change }].slice(-12);
      const verdict = judgeWatch({ day, googleHosted: provider === "google", before: w.before, after });
      if (verdict && !w.decision && !(manual && w.verdict && day < VERDICT_DAY)) {
        w.verdict = verdict;
        w.verdictAt = now;
      }
    }
    w.errors = [];
  } catch (err) {
    watchError(w, `Could not read ${domain}'s figures: ${msg(err)}`);
  } finally {
    w.running = false;
    w.lastCheckAt = now;
    d.updatedAt = Date.now();
    await persistDomains();
  }
}

/** A look right now, from the page. Recorded like any other; never undoes a verdict. */
export async function checkWatchNow(domain: string): Promise<boolean> {
  await loadOnce();
  const d = domains.get(domain.trim().toLowerCase());
  if (!d?.watch || d.watch.running) return false;
  void runWatch(d.domain, true).catch(() => undefined);
  return true;
}

/**
 * A person's call on a watched domain. "remove" blocks it the way Domain
 * Blocked always did — every inbox stopped and deleted, Not Active, tenant
 * queued; "keep" ends the watch with nothing touched.
 */
export async function decideWatch(domain: string, decision: "remove" | "keep"): Promise<boolean> {
  await loadOnce();
  const d = domains.get(domain.trim().toLowerCase());
  const w = d?.watch;
  if (!d || !w || w.decision) return false;
  w.decision = decision === "remove" ? "removed" : "kept";
  w.decidedAt = Date.now();
  d.updatedAt = Date.now();
  await persistDomains();
  if (decision === "remove") {
    const r = await intakeTenantBlock({ domain: d.domain, email: w.email, source: w.source, column: "domain-blocked" });
    return r.outcome !== "invalid";
  }
  return true;
}

export type GoogleStopResult =
  | { outcome: "accepted"; domain: string }
  | { outcome: "duplicate"; domain: string; state: GoogleStopState }
  | { outcome: "invalid"; reason: string };


/**
 * Clay's Stop Sending to Google column said YES: every inbox on the domain,
 * in every workspace, gets the No Sending to Google tag. Nothing else — no
 * stopping, deleting or sheet. Every YES row checks again and tags what's
 * missing; a row arriving while a check is running or in line only counts.
 */
export async function intakeGoogleStop(args: {
  email?: unknown;
  domain?: unknown;
  source?: string;
  /** Tag again now, whenever it was last done (the page's button). */
  force?: boolean;
}): Promise<GoogleStopResult> {
  await loadOnce();
  const email = args.email === undefined ? null : normalizeEmail(args.email);
  const raw = email ? email.slice(email.lastIndexOf("@") + 1) : typeof args.domain === "string" ? args.domain : "";
  const domain = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  if (!DOMAIN_RE.test(domain)) {
    return { outcome: "invalid", reason: `"${String(args.email ?? args.domain ?? "")}" is neither an email address nor a domain` };
  }
  const d = domainState(domain);
  const g = d.googleStop;
  const inLine = g !== undefined && g.doneAt === undefined && shared.queue.some((q) => q.id === googleStopId(domain));
  // Every YES row checks the domain again and tags whatever is missing the
  // tag — only a check already running or in line for it makes this a repeat.
  if (g && (g.running || inLine)) {
    g.hits += 1;
    d.updatedAt = Date.now();
    await persistDomains();
    return { outcome: "duplicate", domain, state: g };
  }
  d.googleStop = {
    requestedAt: Date.now(),
    email: email ?? g?.email ?? undefined,
    source: args.source || "clay",
    tagged: 0,
    alreadyTagged: 0,
    poolRemoved: 0,
    workspaces: [],
    hits: g ? g.hits + 1 : 0,
    errors: [],
    ...(g?.domainHost ? { domainHost: g.domainHost } : {}),
    ...(g?.registrar ? { registrar: g.registrar } : {}),
  };
  d.updatedAt = Date.now();
  await persistDomains();
  enqueue(googleStopId(domain), "google-stop");
  return { outcome: "accepted", domain };
}

async function stopSendingToGoogle(domain: string): Promise<void> {
  await loadOnce();
  const d = domainState(domain);
  const g = d.googleStop;
  if (!g || g.running || g.doneAt !== undefined) return;
  g.running = true;
  g.errors = [];
  await persistDomains();
  const apiKey = serverApiKey();
  try {
    if (!apiKey) throw new Error("PLUSVIBE_API_KEY is not set on the server");
    const places = await inboxesOnDomain(apiKey, domain, g.requestedAt);
    g.workspaces = places.map((p) => ({ workspaceId: p.workspaceId, workspaceName: p.workspaceName, inboxes: p.inboxes.length }));
    g.providers = { google: 0, microsoft: 0, other: 0 };
    for (const p of places) for (const i of p.inboxes) g.providers[bucketOf(i.provider)] += 1;
    Object.assign(g, await hostOf(domain, () => platformFromTags(apiKey, places)));
    if (places.length === 0) g.errors.push(`No inboxes on ${domain} were found in any workspace.`);
    for (const place of places) {
      try {
        const wsTags = await listTags(apiKey, place.workspaceId);
        const tag = await resolveTag(apiKey, place.workspaceId, wsTags, NO_GOOGLE_TAG, "#ff5722");
        // The Google pool tag (General Settings), if this workspace has one.
        const poolName = generalSettings().tags.googlePool.name;
        const pool = findExisting(poolName, wsTags);
        // The account list carries each inbox's tags (by id, or by name):
        // the ones already tagged are counted, not sent again.
        const readDomain = async () => {
          const out: InboxLite[] = [];
          for (let page = 0; page < ACCOUNTS_MAX_PAGES; page++) {
            const rows = await readInboxPage(apiKey, place.workspaceId, page * ACCOUNTS_PAGE, ACCOUNTS_PAGE);
            out.push(...rows.filter((r) => r.email.trim().toLowerCase().endsWith(`@${domain}`)));
            if (rows.length < ACCOUNTS_PAGE) break;
          }
          return out;
        };
        const tagged = (r: InboxLite) => r.tags.includes(tag.id) || r.tags.some((t) => t.trim().toLowerCase() === NO_GOOGLE_TAG.toLowerCase());
        const pages = await readDomain();
        const ids = new Set(place.inboxes.map((i) => i.id));
        const have = new Set(pages.filter((r) => ids.has(r.id) && tagged(r)).map((r) => r.id));
        // No sending to Google means out of the Google pool: the tag comes off
        // every inbox on the domain that carries it.
        if (pool) {
          const inPool = pages
            .filter((r) => ids.has(r.id) && (r.tags.includes(pool.id) || r.tags.some((t) => t.trim().toLowerCase() === poolName.toLowerCase())))
            .map((r) => r.id);
          for (let i = 0; i < inPool.length; i += 100) {
            const part = inPool.slice(i, i + 100);
            await unassignTag(apiKey, place.workspaceId, part, pool.id);
            g.poolRemoved = (g.poolRemoved ?? 0) + part.length;
            await persistDomains();
          }
        }
        const todo = [...ids].filter((id) => !have.has(id));
        g.alreadyTagged += have.size;
        for (let i = 0; i < todo.length; i += 100) {
          const part = todo.slice(i, i + 100);
          await assignTag(apiKey, place.workspaceId, part, tag.id);
          g.tagged += part.length;
          await persistDomains();
        }
        // Read back: an inbox Plusvibe didn't tag is named, not counted as done.
        if (todo.length > 0) {
          const after = await readDomain();
          const missing = after.filter((r) => ids.has(r.id) && !tagged(r));
          if (missing.length > 0) {
            g.tagged -= missing.length;
            g.errors.push(
              `${place.workspaceName || place.workspaceId}: ${missing.length} inbox${missing.length === 1 ? "" : "es"} still don't show the tag after tagging (${missing
                .slice(0, 3)
                .map((r) => r.email)
                .join(", ")}${missing.length > 3 ? "…" : ""}). The next YES row tries again.`
            );
          }
        }
      } catch (err) {
        g.errors.push(`${place.workspaceName || place.workspaceId}: ${msg(err)}`);
      }
    }
    g.doneAt = Date.now();
  } catch (err) {
    g.errors.push(`Could not tag ${domain}'s inboxes: ${msg(err)}. The next YES row tries again.`);
    g.doneAt = Date.now();
  } finally {
    g.running = false;
    d.updatedAt = Date.now();
    await persistDomains();
  }
}

/** Every workspace holding inboxes on the domain, read at `readSince` or later. */
async function inboxesOnDomain(apiKey: string, domain: string, readSince: number): Promise<{ workspaceId: string; workspaceName: string; inboxes: Inbox[] }[]> {
  const workspaces = await workspaceList(apiKey);
  const lists = await Promise.all(workspaces.map((w) => workspaceInboxes(apiKey, w._id, readSince)));
  return workspaces
    .map((w, i) => ({
      workspaceId: w._id,
      workspaceName: w.name ?? "",
      inboxes: lists[i].filter((x) => x.email.trim().toLowerCase().endsWith(`@${domain}`)),
    }))
    .filter((p) => p.inboxes.length > 0);
}

/**
 * A whole domain cancelled the way the old automation cancelled one: its
 * inboxes stopped at once and deleted (now, or once confirmed), the domain
 * Not Active, its tenant onto 🚯 Tenants to Cancel. Run once per domain.
 *
 *   deleted-count  more than N of its Microsoft inboxes deleted by the rules.
 *                  Inboxes still getting replies are kept; a Google stray
 *                  isn't on the tenant, so it stays too.
 *   tenant-block   Clay's Tenant Block column. Every inbox goes, in every
 *                  workspace it is in; a Google one is also listed on
 *                  🛑 Google Inboxes to Cancel.
 */
async function cancelDomain(domain: string): Promise<void> {
  await loadOnce();
  const d = domainState(domain);
  if (d.cancelling || d.cancelledAt !== undefined) return;
  const reason = d.cancelReason ?? "deleted-count";
  const requestedAt = d.cancelRequestedAt ?? Date.now();
  d.cancelling = true;
  d.updatedAt = Date.now();
  await persistDomains();
  const apiKey = serverApiKey();
  try {
    if (!apiKey) throw new Error("PLUSVIBE_API_KEY is not set on the server");
    const settings = await loadSettings();
    const window = { start: toApiDate(daysAgo(JUDGE_WINDOW_DAYS - 1)), end: toApiDate(new Date()) };

    // 1. The inboxes still on the domain that aren't already blocked.
    const blocked = new Set(blockedOn(domain));
    let places: { workspaceId: string; workspaceName: string; inboxes: Inbox[] }[];
    if (reason === "tenant-block") {
      places = await inboxesOnDomain(apiKey, domain, requestedAt);
    } else {
      if (!d.workspaceId) throw new Error("no workspace is known for this domain");
      const inboxes = (await workspaceInboxes(apiKey, d.workspaceId, Date.now())).filter(
        (i) => i.email.trim().toLowerCase().endsWith(`@${domain}`) && bucketOf(i.provider) === "microsoft"
      );
      places = [{ workspaceId: d.workspaceId, workspaceName: d.workspaceName ?? "", inboxes }];
    }
    for (const p of places) p.inboxes = p.inboxes.filter((i) => !blocked.has(i.email.trim().toLowerCase()));
    if (places[0]) {
      d.workspaceId = d.workspaceId ?? places[0].workspaceId;
      d.workspaceName = d.workspaceName ?? places[0].workspaceName;
    }

    // 2. Which go. Deletion count: the ones still getting replies stay, on
    //    their last 14 days. Tenant block: all of them.
    const going: { place: (typeof places)[number]; inbox: Inbox; email: string; figures: ReturnType<typeof figuresFrom>; oooReplyRate: number | null }[] = [];
    d.keptInboxes = [];
    for (const place of places) {
      if (place.inboxes.length === 0) continue;
      if (reason === "tenant-block") {
        for (const i of place.inboxes) going.push({ place, inbox: i, email: i.email.trim().toLowerCase(), figures: null, oooReplyRate: null });
        continue;
      }
      const { rows } = await fetchInboxStats(apiKey, place.workspaceId, place.inboxes, window);
      const plan = planCancellation(
        place.inboxes.map((i) => ({ inbox: i, email: i.email.trim().toLowerCase(), figures: figuresFrom(rows, i) })),
        settings.cancelKeepReplyRate
      );
      d.keptInboxes.push(...plan.keep.map((k) => ({ email: k.email, oooReplyRate: k.oooReplyRate })));
      for (const c of plan.cancel) going.push({ place, inbox: c.inbox, email: c.email, figures: c.figures, oooReplyRate: c.oooReplyRate });
    }
    d.cancelledInboxes = going.map((g) => g.email);
    if (!d.domainHost && !d.registrar) Object.assign(d, await hostOf(domain, () => platformFromTags(apiKey, places)));

    // 3. A record each — the inbox's own, if it was judged before — and
    //    stopped together, workspace by workspace.
    const now = Date.now();
    const jobs: BlockedInboxJob[] = going.map((g) => {
      const prior = [...records.values()].filter((r) => r.email === g.email).sort((a, b) => b.createdAt - a.createdAt)[0];
      const history =
        prior?.verdict && prior.figures && prior.rates && prior.judgedAt
          ? [
              { at: prior.judgedAt, verdict: prior.verdict, sent: prior.figures.sent, bounceRate: prior.rates.bounceRate, oooReplyRate: prior.rates.oooReplyRate },
              ...(prior.history ?? []),
            ].slice(0, MAX_INBOX_HISTORY)
          : prior?.history;
      const job: BlockedInboxJob = {
        id: prior?.id ?? randomUUID(),
        email: g.email,
        domain,
        status: "working",
        createdAt: prior?.createdAt ?? now,
        updatedAt: now,
        judgedAt: now,
        source: prior?.source ?? (reason === "tenant-block" ? "tenant-block" : "domain-cancel"),
        bounceReason: prior?.bounceReason,
        duplicateHits: prior?.duplicateHits ?? 0,
        ...(history ? { history } : {}),
        workspaceId: g.place.workspaceId,
        workspaceName: g.place.workspaceName,
        accountId: g.inbox.id,
        provider: bucketOf(g.inbox.provider),
        providerRaw: g.inbox.provider,
        ...(g.figures ? { window, figures: g.figures, rates: ratesOf(g.figures) } : {}),
        verdict: "block",
        tier: reason === "tenant-block" ? (d.blockColumn === "domain-blocked" ? "domain blocked" : "tenant blocked") : "domain cancelled",
        rule:
          reason === "tenant-block"
            ? "every inbox on the domain goes"
            : `kept only at an OOO reply rate of ${settings.cancelKeepReplyRate}% or more`,
        reasons: [
          reason === "tenant-block"
            ? `Clay's ${d.blockColumn === "domain-blocked" ? "Domain Blocked" : "Tenant Block"} column said YES for ${domain}${d.tenantBlockEmail ? ` (sent with ${d.tenantBlockEmail})` : ""}, so every inbox on it goes`
            : `${domain} was cancelled after ${d.deletedByRules} of its inboxes were deleted, and this one's OOO reply rate ${
                g.oooReplyRate === null ? "could not be read" : `is ${g.oooReplyRate}%, under the ${settings.cancelKeepReplyRate}% keep bar`
              }`,
        ],
        blockedAt: now,
        cancelledWithDomain: true,
        errors: [],
      };
      records.set(job.id, job);
      return job;
    });
    for (const place of places) {
      const here = jobs.filter((j) => j.workspaceId === place.workspaceId);
      if (here.length === 0) continue;
      try {
        const q = await quarantineInboxes(apiKey, place.workspaceId, here.map((j) => j.accountId!));
        for (const j of here) {
          j.sendingStopped = q.sendingStopped;
          j.warmupStopped = q.warmupStopped;
          for (const e of q.errors) pushError(j, `Could not stop ${e}`);
        }
      } catch (err) {
        for (const j of here) pushError(j, `Could not stop sending and warmup: ${msg(err)}`);
      }
    }
    for (const j of jobs) {
      j.status = "awaiting_confirmation";
      await persist(j.id);
    }

    // 4. The domain: Not Active, and its tenant queued to cancel.
    const hasMicrosoft = reason === "deleted-count" || jobs.some((j) => j.provider !== "google") || jobs.length === 0;
    try {
      const r = await setDomainNotActive(domain);
      if (r.error) domainError(d, `Could not set ${domain} Not Active: ${r.error}`);
      else {
        d.notActiveAt = Date.now();
        d.notActiveReason = reason === "tenant-block" ? "tenant-block" : "microsoft-cancelled";
        d.previousStatus = r.previousStatus;
      }
      for (const j of jobs) j.tenantSource = j.tenantSource ?? r.tenantSource;
      if (r.tenantEmail) {
        d.tenantEmail = r.tenantEmail;
        const t = await queueTenant({
          key: r.tenantEmail,
          source: r.tenantSource ?? "",
          domain,
          reason: blockingReason(d),
          workspace: workspacesOf(d, places),
        });
        d.tenantQueued = t.queued;
        d.tenantAlreadyQueued = t.already;
        if (t.error) domainError(d, `Could not queue the tenant on "${tenantsToCancelTab()}": ${t.error}`);
      } else if (!r.error && hasMicrosoft) {
        domainError(d, `${domain} has no ${COL_TENANT_EMAIL} in the sheet, so no tenant was queued to cancel.`);
      }
    } catch (err) {
      domainError(d, `Sheet update failed: ${msg(err)}`);
    }
    // A Google inbox is its own seat: it goes on the Google cancel list.
    for (const j of jobs) {
      if (j.provider !== "google") continue;
      await listOnGoogleCancel(j);
      await persist(j.id);
    }
    if (reason === "tenant-block" && jobs.length === 0) {
      domainError(d, `No inboxes on ${domain} were found in any workspace${blocked.size > 0 ? " that weren't already blocked" : ""}.`);
    }
    d.cancelledAt = Date.now();
    d.cancelling = false;
    d.updatedAt = Date.now();
    await persistDomains();

    // 5. Delete them — now, or when someone confirms, like any blocked inbox.
    if (settings.autoDelete) {
      for (const j of jobs) {
        j.autoDeleted = true;
        j.confirmedAt = Date.now();
        await runDelete(j.id);
      }
    }
  } catch (err) {
    d.cancelling = false;
    // Not asked for any more: the next trigger asks again.
    d.cancelRequestedAt = undefined;
    domainError(d, `Could not cancel ${domain}: ${msg(err)}`);
    d.updatedAt = Date.now();
    await persistDomains();
  }
}

function figuresFrom(rows: Awaited<ReturnType<typeof fetchInboxStats>>["rows"], i: Inbox) {
  const r = rows.find((x) => x.id === i.id || x.email === i.email.trim().toLowerCase());
  return r ? { sent: r.sent, bounces: r.bounces ?? 0, contacted: r.contacted, replies: r.replies, oooReplies: r.oooReplies } : null;
}

// --- Control ---------------------------------------------------------------

export async function listInboxJobs(): Promise<BlockedInboxJob[]> {
  await loadOnce();
  return [...records.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export async function listInboxDomains(): Promise<InboxDomainState[]> {
  await loadOnce();
  return [...domains.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Deletes a blocked inbox someone has confirmed. */
export async function confirmInbox(id: string): Promise<boolean> {
  await loadOnce();
  const rec = records.get(id);
  if (!rec || rec.status !== "awaiting_confirmation") return false;
  rec.confirmedAt = Date.now();
  await runDelete(id);
  return true;
}

/**
 * Deletes every blocked inbox waiting for confirmation, one after another —
 * the ones blocked on their own. Inboxes stopped with their whole domain are
 * decided on the domain's card (confirmDomainInboxes).
 */
export async function confirmAllInboxes(): Promise<number> {
  await loadOnce();
  const waiting = [...records.values()].filter((r) => r.status === "awaiting_confirmation" && !r.cancelledWithDomain);
  for (const r of waiting) r.confirmedAt = Date.now();
  void (async () => {
    for (const r of waiting) await runDelete(r.id);
  })();
  return waiting.length;
}

/** A blocked domain's inboxes still waiting for a decision. */
function waitingOnDomain(domain: string): BlockedInboxJob[] {
  const key = domain.trim().toLowerCase();
  return [...records.values()].filter((r) => r.domain === key && r.cancelledWithDomain && r.status === "awaiting_confirmation");
}

/** Deletes every inbox a domain block stopped and that is still waiting — the domain card's button. */
export async function confirmDomainInboxes(domain: string): Promise<number> {
  await loadOnce();
  const waiting = waitingOnDomain(domain);
  for (const r of waiting) r.confirmedAt = Date.now();
  void (async () => {
    for (const r of waiting) await runDelete(r.id);
  })();
  return waiting.length;
}

/** Deletes every waiting inbox of every blocked domain at once — Home's Delete all. */
export async function confirmAllDomainInboxes(): Promise<{ domains: number; inboxes: number }> {
  await loadOnce();
  const waiting = [...records.values()].filter((r) => r.cancelledWithDomain && r.status === "awaiting_confirmation" && r.confirmedAt === undefined);
  for (const r of waiting) r.confirmedAt = Date.now();
  void (async () => {
    for (const r of waiting) await runDelete(r.id);
  })();
  return { domains: new Set(waiting.map((r) => r.domain)).size, inboxes: waiting.length };
}

/** Keeps every inbox a domain block stopped: not deleted, left stopped. */
export async function dismissDomainInboxes(domain: string): Promise<number> {
  await loadOnce();
  const waiting = waitingOnDomain(domain);
  for (const r of waiting) {
    r.status = "dismissed";
    r.dismissedAt = Date.now();
    r.updatedAt = Date.now();
    await persist(r.id);
  }
  return waiting.length;
}

/**
 * Takes a domain's card off Home. It stays on Blocked Domains and Tenant
 * Blocks. One still being blocked can't be: it isn't finished.
 */
export async function hideInboxDomain(domain: string): Promise<boolean> {
  await loadOnce();
  const d = domains.get(domain.trim().toLowerCase());
  if (!d || d.cancelling || (d.cancelRequestedAt !== undefined && d.cancelledAt === undefined)) return false;
  d.hiddenAt = Date.now();
  await persistDomains();
  return true;
}

/** Keeps a blocked inbox: not deleted, left stopped. */
export async function dismissInbox(id: string): Promise<boolean> {
  await loadOnce();
  const rec = records.get(id);
  if (!rec || rec.status !== "awaiting_confirmation") return false;
  rec.status = "dismissed";
  rec.dismissedAt = Date.now();
  rec.updatedAt = Date.now();
  await persist(id);
  return true;
}

/**
 * Takes a run off Home. The record is kept — a blocked inbox stays on Blocked
 * Inboxes, Blocked Domains, Tenant Blocks and in the stats — and one that
 * wasn't blocked is judged afresh on its next bounce. Only an inbox still in
 * line is dropped outright: nothing has been done to it.
 */
export async function removeInboxJob(id: string): Promise<boolean> {
  await loadOnce();
  const rec = records.get(id);
  // Mid-run, or blocked and waiting on a decision: delete it or keep it stopped.
  if (!rec || rec.status === "working" || rec.status === "deleting" || rec.status === "awaiting_confirmation") return false;
  if (rec.status === "queued") {
    records.delete(id);
    shared.queue = shared.queue.filter((q) => q.id !== id);
    try {
      await fs.unlink(fileFor(id));
    } catch {
      // already gone
    }
    return true;
  }
  rec.hiddenAt = Date.now();
  rec.updatedAt = Date.now();
  await persist(id);
  return true;
}
