import "server-only";

import { createHash, randomUUID } from "crypto";
import { promises as fs, mkdirSync, writeFileSync } from "fs";
import path from "path";
import { onShutdownFlush } from "@/lib/jobs/shutdown";
import { settleRunning } from "@/lib/jobs/settle";
import { acquireSlot } from "@/lib/jobs/rate-limit";
import { plusvibePost, plusvibePut } from "@/lib/plusvibe-server";
import { listTags } from "@/lib/plusvibe-tags";
import {
  batchUpdateCells,
  columnLetter,
  envSpreadsheetId,
  isSheetWritingConfigured,
  quoteTab,
  readTab,
} from "@/lib/google-sheets";
import { extractSheetId, fetchSheetGrid } from "@/lib/sheet";
import { savePreset } from "@/lib/signatures/store";
import { buildSignature } from "@/lib/signatures/generate";
import { prepareBatch, type TagSpec } from "@/lib/tags/bulk-tags";
import { chunk, type InboxLite } from "@/lib/inbox-tags/plan";
import { ACCOUNTS_MAX_PAGES, ACCOUNTS_PAGE, assignTag, readInboxPage, resolveTag } from "@/lib/inbox-tags/api";
import { findPlatformTag, findTldTag, parseDomainHosts, planInboxes } from "@/lib/tags/domain-tags";
import { normalizeEmail } from "@/lib/start-outreach/readiness";
import { CATEGORY_LABELS, splitByCategory, type Category } from "@/lib/start-outreach/categories";
import { weekIsEmpty } from "@/lib/start-outreach/week-settings";
import { schedule } from "@/lib/jobs/outreach-schedule";
import {
  ACTIVE_STATUS,
  describeRun,
  domainsOf,
  parseOutreachSettings,
  planSheetWrites,
  planSignatures,
  signatureFieldsUsable,
  trimFields,
  type MovingInbox,
  type SettingsRow,
} from "@/lib/start-outreach/plan";
import type {
  StartOutreachJob,
  StartOutreachStartPayload,
  StepKey,
  StepRecord,
  JobCategory,
} from "@/lib/jobs/start-outreach-types";
import { CHUNK, MAX_STORED_ERRORS } from "@/lib/jobs/start-outreach-types";
import { domainsTab, generalSettings } from "@/lib/general-settings/settings";

// Server-side manager for Start Outreach runs.
//
// One run moves the chosen inboxes from the warming workspace to the client
// workspace and then, in the client workspace: applies the sending and warmup
// settings, sets each person's signature, adds the "active" tag and the TLD /
// platform tags from the sheet, and writes the client workspace's name into
// the sheet's Client column for each domain.
//
// The move comes first and is checked: only inboxes that are actually found
// in the destination afterwards are touched by the later steps. Each later
// step records what it managed, and a failure in one does not stop the next —
// a signature that could not be set is no reason to leave the tags off.
//
// ONE JOB AT A TIME per API key.

const JOBS_BASE = process.env.JOBS_DIR || path.join(process.cwd(), ".jobs-data");
const JOBS_DIR = path.join(JOBS_BASE, "start-outreach");
/** Plusvibe's listing can lag a move by a moment; look again before giving up. */
const VERIFY_WAIT_MS = Number(process.env.START_OUTREACH_VERIFY_WAIT_MS ?? 2000);
const VERIFY_RETRIES = 2;

interface JobMeta {
  fingerprint: string;
  apiKey?: string;
  aborted: boolean;
  /** The payload lives only in memory while the job runs. */
  payload?: StartOutreachStartPayload;
}

const records = new Map<string, StartOutreachJob>();
const meta = new Map<string, JobMeta>();
let loaded = false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Persistence -----------------------------------------------------------

function fingerprintKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

function fileFor(id: string) {
  return path.join(JOBS_DIR, `${id}.json`);
}

async function persist(id: string) {
  const rec = records.get(id);
  const m = meta.get(id);
  if (!rec || !m) return;
  try {
    await fs.mkdir(JOBS_DIR, { recursive: true });
    await fs.writeFile(fileFor(id), JSON.stringify({ ...rec, fingerprint: m.fingerprint }), "utf8");
  } catch {
    // best-effort
  }
}

/**
 * Still going or about to: both die with the server, because what a run needs
 * to do its work — the key and the batch — is only ever held in memory.
 */
const live = (r: StartOutreachJob) => r.status === "running" || r.status === "queued";

function flushRunningSync() {
  if (![...records.values()].some(live)) return;
  try {
    mkdirSync(JOBS_DIR, { recursive: true });
  } catch {
    return;
  }
  for (const [id, rec] of records) {
    if (!live(rec)) continue;
    const m = meta.get(id);
    if (!m) continue;
    rec.status = "interrupted";
    // Its steps too, or each keeps its spinner and the run looks alive.
    settleRunning(rec);
    rec.updatedAt = Date.now();
    try {
      writeFileSync(fileFor(id), JSON.stringify({ ...rec, fingerprint: m.fingerprint }), "utf8");
    } catch {
      // best-effort
    }
  }
}

onShutdownFlush(flushRunningSync);

async function loadOnce() {
  if (loaded) return;
  loaded = true;
  try {
    await fs.mkdir(JOBS_DIR, { recursive: true });
    for (const f of await fs.readdir(JOBS_DIR)) {
      if (!f.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(JOBS_DIR, f), "utf8")) as StartOutreachJob & {
          fingerprint?: string;
        };
        const fingerprint = parsed.fingerprint ?? "";
        delete (parsed as { fingerprint?: string }).fingerprint;
        if (live(parsed)) parsed.status = "interrupted";
        // Nothing runs at load; mends runs saved before steps were settled.
        settleRunning(parsed);
        parsed.steps = Array.isArray(parsed.steps) ? parsed.steps : [];
        parsed.errors = Array.isArray(parsed.errors) ? parsed.errors : [];
        parsed.notMoved = Array.isArray(parsed.notMoved) ? parsed.notMoved : [];
        parsed.settings = Array.isArray(parsed.settings) ? parsed.settings : [];
        records.set(parsed.id, parsed);
        meta.set(parsed.id, { fingerprint, aborted: false });
      } catch {
        // skip corrupt record
      }
    }
  } catch {
    // nothing to load
  }
}

// --- Creation --------------------------------------------------------------

/** Anything of this key's going or waiting — so a new run knows to queue. */
function activeIdFor(fp: string): string | null {
  for (const [id, m] of meta) {
    if (m.fingerprint !== fp) continue;
    const r = records.get(id);
    if (r && live(r)) return id;
  }
  return null;
}

/**
 * Only one actually GOING. Separate from activeIdFor on purpose: asking "is
 * the slot free?" with a check that counts queued runs would see the very run
 * it is about to start and leave the queue stuck for good.
 */
function runningIdFor(fp: string): string | null {
  for (const [id, m] of meta) {
    if (m.fingerprint !== fp) continue;
    if (records.get(id)?.status === "running") return id;
  }
  return null;
}

/**
 * Starts the oldest run waiting behind the one that just ended.
 *
 * Runs go one at a time: two at once would have two sets of bulk calls and two
 * sets of sheet writes in flight against one account. Queueing means the next
 * batch can be built and sent the moment the inboxes of this one are out of the
 * warming workspace, without waiting for its signatures and tags to finish.
 */
function startNext(fp: string) {
  if (runningIdFor(fp)) return; // one already going, or just started
  let next: { id: string; createdAt: number } | null = null;
  for (const [id, m] of meta) {
    if (m.fingerprint !== fp || m.aborted || !m.apiKey || !m.payload) continue;
    const r = records.get(id);
    if (!r || r.status !== "queued") continue;
    if (!next || r.createdAt < next.createdAt) next = { id, createdAt: r.createdAt };
  }
  if (!next) return;
  const rec = records.get(next.id)!;
  rec.status = "running";
  rec.updatedAt = Date.now();
  void persist(next.id);
  void runJob(next.id);
}

const STEP_ORDER: StepKey[] = ["move", "verify", "settings", "signatures", "tags", "sheet", "matching"];

// The ESP Matching & Campaign Limits app: it is what hands out the google-pool
// and microsoft-pool tags and sets the campaign limits, once a day. Inboxes
// that land after that day's run would sit without a pool tag until the next
// morning, so a run for the client is asked for as soon as they arrive.
const ESP_MATCHING_URL = (
  process.env.ESP_MATCHING_URL ?? "https://plusvibe-esp-matching-campaign-limits-change-production.up.railway.app"
).replace(/\/+$/, "");

/** Asks ESP Matching to run for one client; it queues behind a run already going. */
async function requestMatchingRun(workspaceId: string): Promise<string> {
  const res = await fetch(`${ESP_MATCHING_URL}/api/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceIds: [workspaceId], queue: true }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as { queued?: boolean; error?: string };
  if (res.status === 409) throw new Error("ESP Matching is busy with another run; run this client there by hand.");
  if (!res.ok) throw new Error(body.error ? `ESP Matching said: ${body.error}` : `ESP Matching answered ${res.status}.`);
  return body.queued
    ? "Queued behind the ESP Matching run already going — pool tags and limits follow when it is this client's turn."
    : "ESP Matching run started — pool tags and limits follow in a few minutes.";
}

export async function createJob(apiKey: string, payload: StartOutreachStartPayload): Promise<string> {
  await loadOnce();
  const fp = fingerprintKey(apiKey);
  // A run already going does not block this one: it waits its turn and starts
  // itself. Everything below still has to pass before it is accepted, so a
  // batch that could never work is refused now rather than in ten minutes.
  const waitBehind = activeIdFor(fp) !== null;

  // Re-checked here rather than trusted from the browser: this is the last
  // point before real inboxes move.
  if (!payload.sourceWorkspaceId || !payload.destWorkspaceId) {
    throw new Error("Pick both the warming workspace and the destination.");
  }
  if (payload.sourceWorkspaceId === payload.destWorkspaceId) {
    throw new Error("The destination has to be a different workspace from the one the inboxes are warming in.");
  }
  if (payload.inboxes.length === 0) throw new Error("No inboxes to move.");
  // Every week in the batch is parsed before anything moves: a number Plusvibe
  // would refuse must not be found out halfway through a move, and week 2's
  // must not be found out a week later at six in the morning.
  const split = splitByCategory(payload.inboxes);
  for (const g of split.groups) {
    const weeks = payload.weeks[g.category];
    if (!weeks) throw new Error(`No settings were given for ${CATEGORY_LABELS[g.category]}.`);
    for (const [label, input] of [["Week 1", weeks.week1], ["Week 2", weeks.week2]] as const) {
      const problem = Object.values(parseOutreachSettings(input).problems).find(Boolean);
      if (problem) throw new Error(`${CATEGORY_LABELS[g.category]} — ${label}: ${problem}`);
    }
  }
  if (split.groups.length === 0) {
    throw new Error("None of these domains could be sorted into Google, Azure 25 or Azure 50, so there are no settings to apply.");
  }
  if (payload.signatures && !signatureFieldsUsable(payload.signatures)) {
    throw new Error("Signatures need at least one job title and one company name.");
  }

  const domains = domainsOf(payload.inboxes);
  const jobCategories: JobCategory[] = split.groups.map((g) => {
    const weeks = payload.weeks[g.category]!;
    return {
      category: g.category,
      inboxes: g.inboxes.length,
      week1: parseOutreachSettings(weeks.week1).summary,
      week2Scheduled: !weekIsEmpty(weeks.week2),
    };
  });
  const id = randomUUID();
  const now = Date.now();
  const steps: StepRecord[] = STEP_ORDER.map((key) => ({ key, state: "pending", done: 0, total: 0 }));
  const record: StartOutreachJob = {
    id,
    label: describeRun({
      inboxes: payload.inboxes.length,
      domains: domains.length,
      source: payload.sourceWorkspaceName,
      destination: payload.destWorkspaceName,
    }),
    status: waitBehind ? "queued" : "running",
    createdAt: now,
    updatedAt: now,
    source: { id: payload.sourceWorkspaceId, name: payload.sourceWorkspaceName },
    destination: { id: payload.destWorkspaceId, name: payload.destWorkspaceName },
    inboxes: payload.inboxes.length,
    domains: domains.length,
    steps,
    settings: jobCategories.flatMap((c) => c.week1),
    categories: jobCategories,
    signatures: !!payload.signatures,
    activeTag: payload.activeTag,
    domainTags: !!payload.domainTags,
    sheet: payload.sheet.updateSheet,
    notMoved: [],
    errors: [],
  };

  records.set(id, record);
  meta.set(id, { fingerprint: fp, apiKey, aborted: false, payload });
  await persist(id);
  if (!waitBehind) void runJob(id);
  return id;
}

// --- The run ---------------------------------------------------------------

class AbortedError extends Error {}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : "Unknown error";
}

function pushError(rec: StartOutreachJob, text: string) {
  if (rec.errors.length < MAX_STORED_ERRORS) rec.errors.push(text);
  else rec.errorsTruncated = true;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : word.endsWith("x") ? "es" : "s"}`;
}

/** A moved inbox as the destination lists it, with the name it was chosen with. */
interface Arrived extends InboxLite {
  domain: string;
  firstName?: string;
  lastName?: string;
}

async function runJob(id: string) {
  const rec = records.get(id);
  const m = meta.get(id);
  if (!rec || !m || !m.apiKey || !m.payload) return;
  const apiKey = m.apiKey;
  const payload = m.payload;
  const step = (key: StepKey) => rec.steps.find((s) => s.key === key)!;
  const check = () => {
    if (m.aborted) throw new AbortedError();
  };
  const touch = async () => {
    rec.updatedAt = Date.now();
    await persist(id);
  };
  const finish = (s: StepRecord, note?: string) => {
    if (note) s.note = note;
    s.state = s.error ? (s.done > 0 ? "partial" : "error") : "done";
  };
  const fail = (s: StepRecord, text: string) => {
    s.error = s.error ? `${s.error} ${text}` : text;
    pushError(rec, `${stepName(s.key)}: ${text}`);
  };

  try {
    // 1. Move -----------------------------------------------------------------
    const move = step("move");
    move.state = "running";
    move.total = payload.inboxes.length;
    await touch();
    for (const part of chunk(payload.inboxes, CHUNK)) {
      check();
      try {
        await acquireSlot();
        const res = await plusvibePost<{ moved?: number }>({
          apiKey,
          path: "/account/move-workspace",
          body: {
            workspace_id: payload.sourceWorkspaceId,
            to_workspace_id: payload.destWorkspaceId,
            ids: part.map((i) => i.id),
          },
        });
        const moved = typeof res?.moved === "number" ? res.moved : part.length;
        move.done += moved;
        if (moved < part.length) {
          fail(move, `${part.length - moved} of ${part.length} were not moved (Plusvibe skips ids it cannot find in the warming workspace).`);
        }
      } catch (err) {
        fail(move, `${plural(part.length, "inbox")} could not be moved (${part.slice(0, 3).map((i) => i.email).join(", ")}${part.length > 3 ? ", …" : ""}): ${msg(err)}`);
      }
      await touch();
    }
    finish(move, `${move.done} of ${move.total} moved`);
    await touch();
    if (move.done === 0) {
      for (const k of STEP_ORDER.slice(1)) step(k).state = "skipped";
      throw new Error("Nothing was moved, so nothing else was done.");
    }

    // 2. Verify ---------------------------------------------------------------
    const verify = step("verify");
    verify.state = "running";
    verify.total = payload.inboxes.length;
    await touch();
    let arrived: Arrived[] = [];
    try {
      const wanted = new Map(payload.inboxes.map((i) => [normalizeEmail(i.email), i] as const));
      for (let attempt = 0; attempt <= VERIFY_RETRIES; attempt++) {
        check();
        if (VERIFY_WAIT_MS > 0) await sleep(VERIFY_WAIT_MS);
        arrived = await findInDestination(apiKey, payload.destWorkspaceId, wanted, check);
        verify.done = arrived.length;
        await touch();
        if (arrived.length >= move.done) break;
      }
      const found = new Set(arrived.map((a) => normalizeEmail(a.email)));
      rec.notMoved = payload.inboxes.map((i) => i.email).filter((e) => !found.has(normalizeEmail(e)));
      if (rec.notMoved.length > 0) {
        fail(verify, `${plural(rec.notMoved.length, "inbox")} not found in ${payload.destWorkspaceName} after the move; they were left as they are.`);
      }
    } catch (err) {
      if (err instanceof AbortedError) throw err;
      fail(verify, `Could not read the destination's inboxes: ${msg(err)}`);
    }
    finish(verify, `${arrived.length} of ${payload.inboxes.length} found in ${payload.destWorkspaceName}`);
    await touch();
    if (arrived.length === 0) {
      for (const k of STEP_ORDER.slice(2)) step(k).state = "skipped";
      throw new Error("None of the moved inboxes could be found in the destination, so their settings, signatures and tags were not touched.");
    }

    const dest = payload.destWorkspaceId;
    const ids = arrived.map((a) => a.id);

    // 3. Settings -------------------------------------------------------------
    // Week 1, one category at a time: the three kinds of infrastructure send at
    // different volumes, so a single bulk-update for the whole batch would put
    // an Azure 50's numbers on a Google seat.
    const settings = step("settings");
    settings.state = "running";
    settings.total = arrived.length;
    await touch();
    const idByEmail = new Map(arrived.map((a) => [normalizeEmail(a.email), a.id] as const));
    /** Addresses that actually arrived, per category — what week 2 will take. */
    const switchedEmails = new Map<Category, string[]>();
    for (const g of splitByCategory(payload.inboxes).groups) {
      const weeks = payload.weeks[g.category];
      if (!weeks) continue;
      const here = g.inboxes
        .map((i) => ({ email: normalizeEmail(i.email), id: idByEmail.get(normalizeEmail(i.email)) }))
        .filter((x): x is { email: string; id: string } => !!x.id);
      if (here.length === 0) continue;
      switchedEmails.set(g.category, here.map((x) => x.email));
      const body = parseOutreachSettings(weeks.week1).body;
      for (const part of chunk(here.map((x) => x.id), CHUNK)) {
        check();
        try {
          await acquireSlot();
          await plusvibePut({ apiKey, path: "/account/bulk-update", body: { workspace_id: dest, ids: part, ...body } });
          settings.done += part.length;
        } catch (err) {
          fail(settings, `${CATEGORY_LABELS[g.category]}: ${plural(part.length, "inbox")} were not updated: ${msg(err)}`);
        }
        await touch();
      }
    }
    finish(settings, `${settings.done} of ${settings.total} updated on week 1 settings`);
    await touch();

    // Book the week 2 switch on what actually arrived — an inbox that never
    // made it must not be scheduled for a change it will never receive.
    try {
      const booked = await schedule({
        jobId: rec.id,
        workspaceId: dest,
        workspaceName: payload.destWorkspaceName,
        categories: [...switchedEmails.entries()].map(([category, emails]) => ({
          category,
          emails,
          settings: payload.weeks[category]!.week2,
          from: payload.weeks[category]!.week1,
        })),
      });
      if (booked) {
        rec.scheduledSwitchId = booked.id;
        rec.scheduledFor = booked.dueAt;
      }
    } catch (err) {
      // The batch is already on its week 1 numbers, which is the half that
      // matters today; a switch that could not be booked is said so plainly
      // rather than failing the run.
      pushError(rec, `The week 2 switch could not be scheduled: ${msg(err)}. The inboxes are on week 1.`);
    }
    await touch();

    // 4. Signatures -----------------------------------------------------------
    const sig = step("signatures");
    if (!payload.signatures) {
      sig.state = "skipped";
      sig.note = "Not asked for.";
    } else {
      sig.state = "running";
      const fields = trimFields(payload.signatures);
      const plan = planSignatures(
        arrived.map((a) => ({
          id: a.id,
          email: a.email,
          domain: a.domain,
          provider: a.provider ?? "",
          firstName: a.firstName,
          lastName: a.lastName,
        }))
      );
      sig.total = plan.withName;
      await touch();
      let people = 0;
      for (const person of plan.people) {
        check();
        const built = buildSignature(fields, person.first, person.last);
        if (!built) {
          fail(sig, `No signature could be built for ${person.first} ${person.last}.`.replace(/\s+\./, "."));
          continue;
        }
        people += 1;
        for (const part of chunk(person.ids, CHUNK)) {
          check();
          try {
            await acquireSlot();
            await plusvibePut({
              apiKey,
              path: "/account/bulk-update",
              body: { workspace_id: dest, ids: part, signature: built.signature },
            });
            sig.done += part.length;
          } catch (err) {
            fail(sig, `${person.first} ${person.last}: ${plural(part.length, "inbox")} did not get the signature: ${msg(err)}`);
          }
          await touch();
        }
      }
      const noName = plan.noName > 0 ? ` · ${plural(plan.noName, "inbox")} with no first name skipped` : "";
      finish(sig, `${sig.done} inbox${sig.done === 1 ? "" : "es"} across ${plural(people, "person").replace("persons", "people")}${noName}`);
      // Remembered for the destination, so the next batch fills in the same.
      try {
        await savePreset(apiKey, dest, fields);
      } catch {
        // a convenience; not part of the run
      }
    }
    await touch();

    // 5. Tags -----------------------------------------------------------------
    const tags = step("tags");
    if (!payload.activeTag && !payload.domainTags) {
      tags.state = "skipped";
      tags.note = "Not asked for.";
    } else {
      tags.state = "running";
      await touch();
      const notes: string[] = [];
      let existing: { id: string; name: string }[] = [];
      let tagsOk = true;
      try {
        await acquireSlot();
        existing = await listTags(apiKey, dest);
      } catch (err) {
        tagsOk = false;
        fail(tags, `Could not read the destination's tags: ${msg(err)}`);
      }

      if (tagsOk && payload.activeTag) {
        try {
          const t = await resolveTag(apiKey, dest, existing, payload.activeTag, generalSettings().tags.active.color);
          if (t.created) existing.push({ id: t.id, name: payload.activeTag });
          const todo = arrived.filter((a) => !a.tags.includes(t.id)).map((a) => a.id);
          let n = 0;
          for (const part of chunk(todo, CHUNK)) {
            check();
            try {
              await assignTag(apiKey, dest, part, t.id);
              n += part.length;
            } catch (err) {
              fail(tags, `"${payload.activeTag}" was not added to ${plural(part.length, "inbox")}: ${msg(err)}`);
            }
            await touch();
          }
          tags.done += n;
          notes.push(`"${payload.activeTag}" on ${n}${todo.length < arrived.length ? ` (${arrived.length - todo.length} had it)` : ""}`);
        } catch (err) {
          if (err instanceof AbortedError) throw err;
          fail(tags, `Could not find or create the "${payload.activeTag}" tag: ${msg(err)}`);
        }
      }

      if (tagsOk && payload.domainTags) {
        // The sheet's Domain Host column gives the platform; a sheet that
        // cannot be read still leaves the TLD tags to add.
        let hosts = new Map<string, string>();
        try {
          hosts = parseDomainHosts(await readDomainsTab(payload.sheet)).hosts;
        } catch (err) {
          fail(tags, `The Domain Host column could not be read, so no platform tags were added: ${msg(err)}`);
        }
        try {
          // Only the tags these domains actually need are created.
          const domains = domainsOf(arrived);
          const tldSpecs = prepareBatch(payload.domainTags.tld).specs;
          const platformSpecs = prepareBatch(payload.domainTags.platform).specs;
          const neededTld = uniqueSpecs(domains.map((d) => findTldTag(d, tldSpecs)));
          const neededPlatform = uniqueSpecs(
            domains.map((d) => {
              const h = hosts.get(d);
              return h ? findPlatformTag(h, platformSpecs) : undefined;
            })
          );
          const tldTags = await ensure(apiKey, dest, existing, neededTld);
          const platformTags = await ensure(apiKey, dest, existing, platformSpecs.length ? neededPlatform : []);
          const plan = planInboxes(arrived, tldTags, platformTags, hosts);
          const nameOf = new Map([...tldTags, ...platformTags].map((t) => [t.id, t.name]));
          let assigned = 0;
          for (const [tagId, list] of plan.assignments) {
            for (const part of chunk(list, CHUNK)) {
              check();
              try {
                await assignTag(apiKey, dest, part, tagId);
                assigned += part.length;
              } catch (err) {
                fail(tags, `"${nameOf.get(tagId) ?? tagId}" was not added to ${plural(part.length, "inbox")}: ${msg(err)}`);
              }
              await touch();
            }
          }
          tags.done += assigned;
          const c = plan.counts;
          notes.push(
            `TLD on ${c.tldAssign}${c.tldHas ? ` (${c.tldHas} had one)` : ""}${c.tldNoTag ? `, ${c.tldNoTag} with no tag for the TLD` : ""}`,
            `platform on ${c.platformAssign}${c.platformHas ? ` (${c.platformHas} had one)` : ""}${c.notInSheet ? `, ${c.notInSheet} not in the sheet` : ""}${c.hostNoTag ? `, ${c.hostNoTag} with no tag for the host` : ""}`
          );
        } catch (err) {
          if (err instanceof AbortedError) throw err;
          fail(tags, `The domain tags could not be added: ${msg(err)}`);
        }
      }
      tags.total = tags.done;
      finish(tags, notes.join(" · ") || undefined);
    }
    await touch();

    // 6. Sheet ----------------------------------------------------------------
    const sheet = step("sheet");
    if (!payload.sheet.updateSheet) {
      sheet.state = "skipped";
      sheet.note = "Not asked for.";
    } else {
      sheet.state = "running";
      await touch();
      try {
        const sheetId = sheetIdFor(payload.sheet);
        if (!isSheetWritingConfigured()) throw new Error("Sheet writing is not set up on the server (GOOGLE_SERVICE_ACCOUNT_JSON).");
        if (!sheetId) throw new Error("No spreadsheet to write to: sync the sheet in the header or set SPREADSHEET_ID.");
        const tab = payload.sheet.tab?.trim() || domainsTab();
        const grid = await readTab(sheetId, tab);
        const plan = planSheetWrites(grid, domainsOf(arrived));
        if (plan.problem) throw new Error(plan.problem);
        sheet.total = plan.rows.length;
        if (plan.writes.length > 0) {
          check();
          await batchUpdateCells(
            sheetId,
            plan.writes.map((w) => ({
              range: `${quoteTab(tab)}!${columnLetter(w.column)}${w.row}`,
              value: w.value,
            }))
          );
          sheet.done = plan.rows.length;
        }
        const bits = [
          `${plural(plan.rows.length, "row")} set to Status ${ACTIVE_STATUS}, warmup columns cleared`,
        ];
        if (plan.alreadySet.length) bits.push(`${plan.alreadySet.length} already read that way`);
        if (plan.notInSheet.length) {
          bits.push(`${plural(plan.notInSheet.length, "domain")} not in the sheet: ${plan.notInSheet.slice(0, 5).join(", ")}${plan.notInSheet.length > 5 ? ", …" : ""}`);
        }
        if (plan.missingColumns.length) {
          fail(sheet, `The tab has no ${plan.missingColumns.map((c) => `"${c}"`).join(" or ")} column, so that was left alone.`);
        }
        finish(sheet, bits.join(" · "));
      } catch (err) {
        if (err instanceof AbortedError) throw err;
        fail(sheet, msg(err));
        finish(sheet);
      }
    }

    // ---- 7. ask ESP Matching to run for the client ----
    const matching = step("matching");
    if (!ESP_MATCHING_URL || arrived.length === 0) {
      matching.state = "skipped";
      matching.note = arrived.length === 0 ? "Nothing arrived, so there is nothing to match." : "No ESP Matching address set.";
    } else {
      matching.state = "running";
      matching.total = 1;
      await touch();
      try {
        const note = await requestMatchingRun(payload.destWorkspaceId);
        matching.done = 1;
        finish(matching, note);
      } catch (err) {
        fail(matching, msg(err));
        finish(matching);
      }
    }

    const broken = rec.steps.some((s) => s.state === "error");
    rec.status = broken && arrived.length === 0 ? "error" : "done";
  } catch (err) {
    if (err instanceof AbortedError || m.aborted) {
      rec.status = "aborted";
      for (const s of rec.steps) if (s.state === "running") s.state = "partial";
    } else {
      pushError(rec, msg(err));
      rec.status = "error";
    }
  } finally {
    rec.finishedAt = Date.now();
    rec.updatedAt = rec.finishedAt;
    // Nothing sensitive outlives the run.
    m.apiKey = undefined;
    m.payload = undefined;
    await persist(id);
    // Whatever happened here — done, stopped, failed — the next batch waiting
    // behind it goes now. A run that broke must not strand the queue.
    startNext(m.fingerprint);
  }
}

function stepName(key: StepKey): string {
  return (
    {
      move: "Move",
      verify: "Check",
      settings: "Settings",
      signatures: "Signatures",
      tags: "Tags",
      sheet: "Sheet",
      matching: "ESP Matching",
    } as Record<StepKey, string>
  )[key];
}

/** Pages the destination and picks out the inboxes we sent, by address. */
async function findInDestination(
  apiKey: string,
  workspaceId: string,
  wanted: Map<string, MovingInbox>,
  check: () => void
): Promise<Arrived[]> {
  const out: Arrived[] = [];
  for (let page = 0; page < ACCOUNTS_MAX_PAGES; page++) {
    check();
    const batch = await readInboxPage(apiKey, workspaceId, page * ACCOUNTS_PAGE, ACCOUNTS_PAGE);
    for (const b of batch) {
      const sent = wanted.get(normalizeEmail(b.email));
      if (!sent || !b.id) continue;
      out.push({ ...b, email: b.email, domain: sent.domain, firstName: sent.firstName, lastName: sent.lastName });
    }
    if (batch.length < ACCOUNTS_PAGE) break;
    if (out.length >= wanted.size) break;
  }
  return out;
}

function uniqueSpecs(list: (TagSpec | undefined)[]): TagSpec[] {
  const seen = new Set<string>();
  const out: TagSpec[] = [];
  for (const s of list) {
    if (!s) continue;
    const k = s.name.trim().toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

async function ensure(
  apiKey: string,
  workspaceId: string,
  existing: { id: string; name: string }[],
  specs: TagSpec[]
): Promise<{ name: string; id: string }[]> {
  const out: { name: string; id: string }[] = [];
  for (const spec of specs) {
    const t = await resolveTag(apiKey, workspaceId, existing, spec.name, spec.color);
    out.push({ name: spec.name, id: t.id });
    if (t.created) existing.push({ id: t.id, name: spec.name });
  }
  return out;
}

function sheetIdFor(sheet: StartOutreachStartPayload["sheet"]): string | null {
  const fromUrl = sheet.url ? extractSheetId(sheet.url) : null;
  return fromUrl ?? envSpreadsheetId();
}

/**
 * The Domains tab: through the service account when set up (works for a
 * private sheet), otherwise the public CSV of the synced sheet.
 */
async function readDomainsTab(sheet: StartOutreachStartPayload["sheet"]): Promise<string[][]> {
  const tab = sheet.tab?.trim() || domainsTab();
  const id = sheetIdFor(sheet);
  if (isSheetWritingConfigured() && id) return readTab(id, tab);
  if (sheet.url) return fetchSheetGrid(sheet.url, tab);
  throw new Error("No sheet to read: sync the sheet in the header or set SPREADSHEET_ID.");
}

// --- Query / control -------------------------------------------------------

function owned(apiKey: string, id: string) {
  const rec = records.get(id);
  const m = meta.get(id);
  if (!rec || !m || m.fingerprint !== fingerprintKey(apiKey)) return null;
  return { rec, m };
}

/**
 * Week 1 as a run applied it, per category — what its week 2 switch changes
 * from. Read by id alone: a switch belongs to the install, not to a key.
 * Null when the run is no longer kept.
 */
export async function week1Of(jobId: string): Promise<Map<string, SettingsRow[]> | null> {
  await loadOnce();
  const rec = records.get(jobId);
  if (!rec) return null;
  return new Map(rec.categories.map((c) => [c.category, c.week1]));
}

export async function listJobs(apiKey: string): Promise<StartOutreachJob[]> {
  await loadOnce();
  const fp = fingerprintKey(apiKey);
  const out: StartOutreachJob[] = [];
  for (const [id, m] of meta) {
    if (m.fingerprint !== fp) continue;
    const rec = records.get(id);
    if (rec) out.push(rec);
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

/** Stops a running job. What is already done stays done. */
export async function abortJob(apiKey: string, id: string): Promise<boolean> {
  await loadOnce();
  const o = owned(apiKey, id);
  if (!o) return false;
  o.m.aborted = true;
  // One that never started has no loop to notice the flag, so it is stopped
  // here — otherwise it would sit "queued" for good and hold up the ones
  // behind it.
  if (o.rec.status === "queued") {
    o.rec.status = "aborted";
    o.rec.finishedAt = Date.now();
    o.rec.updatedAt = o.rec.finishedAt;
    o.m.apiKey = undefined;
    o.m.payload = undefined;
    await persist(id);
  }
  return true;
}

export async function deleteJob(apiKey: string, id: string): Promise<boolean> {
  await loadOnce();
  const o = owned(apiKey, id);
  if (!o) return false;
  o.m.aborted = true;
  records.delete(id);
  meta.delete(id);
  try {
    await fs.unlink(fileFor(id));
  } catch {
    // already gone
  }
  return true;
}
