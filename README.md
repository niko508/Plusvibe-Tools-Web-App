# Plusvibe Tools

A clean, minimal web app that bundles bulk utilities for [Plusvibe](https://plusvibe.ai),
built entirely on the [Plusvibe API](https://developer.plusvibe.ai/). Pick a tool,
point it at a workspace, and run work that would otherwise take dozens of clicks.

## Tools

| Tool | Status | What it does |
| --- | --- | --- |
| **Domain Performance Monitoring** | ✅ Live | Breaks a workspace's email stats down by **sending domain** over any date range — sent volume, reply / positive-reply rates, and bounce rate, side by side, with an over-time chart and CSV export. |
| **Create Email Copy Variations** | ✅ Live | Pick a campaign, paste a batch of variants in the `VARIANT n — name` format, and add them all to a sequence step in one pass — keeping the existing subject line and the variants already there. |
| **Azure Start Warmup** | ✅ Live | Upload the Azure mailbox export and the run does the rest: writes each domain's tenant email + a "Warming Up" status into the Domains sheet, then polls Plusvibe **hourly for up to 7 days**, applying the standard warmup config and switching warmup on for each inbox as it appears. Survives closing the tab; inboxes that never show up are listed for troubleshooting. |
| **Create All Campaign Types** | ✅ Live | Takes one campaign and builds the other three (🔵, Opt Out, 🔵 Opt Out) via `/campaign/duplicate` with sub-sequences, appends the opt-out spintax to step 1 of both Opt Out copies, sorts the not-contacted leads by mailbox provider and splits them four ways — Microsoft into the 🔵 campaigns, the rest halved between the original and its Opt Out copy — then activates all four via `/campaign/launch`. Background job with four-step progress; one job at a time; re-running adopts copies it already made. |
| **Create Follow Up Emails** | ✅ Live | Keeps a numbered library of follow-up templates (add/delete/bulk-paste, stored server-side per API key) and adds them all as variants of step 2 on any campaign — creating step 2 if the campaign only has step 1. The `SERVICE OFFERING / OFFER` placeholder is replaced with the offer sentence entered on the run. Preview before writing; re-running skips anything already there. |
| **General Bulk Actions** | ✅ Live | A container for actions that run across many workspaces at once, with a shared multi-select workspace picker. First action: **Add webhook** — creates the same webhook (`POST /hook/add`) in every selected workspace, skipping any that already point at the same URL. Preview before writing; each workspace reports its own outcome. |
| **Remove 50 Inboxes from Domain** | ✅ Live | Trims every domain in a workspace down to 50 inboxes, deleting the **worst warmup-health** ones first, then applies the standard warmup config and enables warmup on the ones kept. Runs as a background job. |
| **Remove Inboxes** | ✅ Live | Paste a list of sending domains, scan every workspace to find their inboxes, preview exactly what will be removed, then delete them in a **server-side background job** you can leave running. |
| **Volume Targets** (inside Sending Capacity) | ✅ Live | Sending Capacity's main table shows, beside each workspace's inboxes and capacity, its daily target, the delta, its lead mix and the Google and Azure inboxes to add or that are spare. The **Set targets** tab is where the targets are typed in and the **lead mix** measured: the share of a client's leads on Google mail servers, read on request from the new leads contacted over the last 180 days (per recipient provider) and then kept; a typed Google % overrides it. |
| **Start Outreach: share all ready inboxes** | ✅ Live | On the Start Outreach page, one step shares every ready domain between the clients that are short of their volume target: Google domains to clients short of Google capacity, Azure to Azure, the same fraction of each shortfall when there is not enough, whole domains, oldest first. A preview lists what each client gets; unticking one re-shares its part. Confirming queues one ordinary Start Outreach run per client (`POST /api/jobs/start-outreach/allocate`). |
| Mailbox Health Audit | 🔜 Planned | Scan every mailbox for warmup health, bounce rates and disconnects. |
| Bulk Mailbox Actions | 🔜 Planned | Apply daily-limit, warmup and tagging changes across many mailboxes at once. |

## Start Outreach from another app (`POST /api/jobs/start-outreach/auto`)

Outengine Bulk Actions' **Replace Domains (Automated)** hands a replaced domain
back to its client once it has warmed for 15 days. It calls this endpoint with
the account's Plusvibe key (`x-pv-key`) and
`{ sourceWorkspaceId, destWorkspaceId, domains }`. Every inbox on those
domains in the source workspace goes into one ordinary Start Outreach run,
built the way the page builds it: the saved week 1 / week 2 numbers for each
category, the destination's saved signature details (else the source's;
signatures are skipped when neither has a title and a company), the active tag
and TLD / platform tags from General Settings, and the Domains sheet update.
The run is queued like any other, shows on the Start Outreach page, and books
its week 2 switch.

## How Azure Start Warmup works

A run has three phases and can span days, so it lives entirely server-side:

1. **Wait** — an optional delay (0–72h) before anything happens.
2. **Sheet** — matches every domain in the upload against the `Domain` column of
   the Domains tab, then writes the `Tenant Email Address` and sets `Status` to
   `Warming Up`. Columns are located by header name, not position. Domains with
   no row in the tab are reported rather than silently skipped. A sheet failure
   is **not fatal** — the Plusvibe half still runs.
3. **Poll** — every hour, lists the workspace's inboxes and, for every uploaded
   address that has appeared since the last check, applies the warmup config
   (daily limit 18, ramp-up on from 2 with +3/day, 10% randomization, 46% reply
   rate, `America/New_York`) and PATCHes warmup to `ACTIVE`. It stops when every
   uploaded inbox is warming, or after **7 days** — whichever comes first.

Anything that fails on one pass stays pending and is retried on the next, so a
transient API error doesn't lose inboxes. Inboxes that never appeared are listed
in the run and downloadable as CSV for troubleshooting.

Because a run outlives any deploy, the whole state (including the uploaded rows
and which inboxes are already warming) is persisted. A run interrupted by a
redeploy shows a **Resume** button, which restarts it from where it stopped and
skips what's already done. Mailbox passwords in the CSV are never read.

### Google Sheets write access (`GOOGLE_SERVICE_ACCOUNT_JSON`)

Reading sheets elsewhere in the app uses the public CSV export and needs no
credentials, but **writing** does. Set it up once:

1. In [Google Cloud Console](https://console.cloud.google.com/), create (or pick)
   a project → **APIs & Services** → enable the **Google Sheets API**.
2. **Credentials → Create credentials → Service account**. Give it a name; no
   roles are needed.
3. Open the service account → **Keys → Add key → Create new key → JSON**.
4. Share the Domains spreadsheet with the service account's email
   (`…@….iam.gserviceaccount.com`) as an **Editor**.
5. In Railway, add a variable `GOOGLE_SERVICE_ACCOUNT_JSON` containing the whole
   downloaded JSON file, and redeploy.

The tool reports whether writing is configured before you start a run, and a
`403` from Google is surfaced with the exact service-account address to share
with. Without it, the run still does the Plusvibe warmup half and says the sheet
step was skipped.

## How Create Email Copy Variations works

Sequences aren't a standalone resource in the Plusvibe API — they're an embedded
field on the campaign, read via `GET /campaign/list-all` and written via
`PATCH /campaign/update/campaign`.

**The `sequences` array is replace-the-whole-thing.** Sending only the new
variants would wipe the existing copy. (Plusvibe support, confirming: *"you need
to use the patch campaign endpoint, and pass the existing variations plus the new
variation."*) So every write here is a read-modify-write:

1. Re-read the campaign **server-side at apply time** — not from the browser's
   preview state — so the merge is based on what's actually stored right now.
2. Append the new variants to the target step, carrying **every** existing step
   and variation through untouched.
3. `PATCH` the full array, then **re-read to verify** the variation count landed
   (the PATCH response doesn't echo the sequences back).

**`sequences` also returns variations that were deleted in the Plusvibe UI.**
Duplicating a campaign or removing steps leaves them behind, and the sequences
payload carries no flag to tell them apart — Plusvibe's own UI hides them, so a
step showing 1 variation can come back from the API with 37. Writing those back
would **resurrect them as live copy**. So before any read or write, the tool
cross-references `GET /campaign/get/variation-stats`, which does expose
`is_del`, and drops anything explicitly marked deleted from every step. (Only
explicitly-flagged variations are dropped — a variation merely absent from stats
is kept, since absence isn't proof of deletion.) A write therefore also cleans
the stale entries out of the sequence.

Other safeguards:

- **Subject line is preserved**, not regenerated — new variants inherit the
  step's existing subject and preheader verbatim.
- **Stale-preview guard**: the apply sends the variation count the preview was
  built from; if the step changed in the meantime the write is rejected with a
  409 instead of merging against stale data.
- **Variation letters** follow the API's `^([A-Z]|[ABC][A-Z])$` rule (A–Z, AA–CZ,
  104 max per step). Letters belonging to *disabled* variants — which can be
  absent from `sequences` but still live on the campaign — are read from
  `GET /campaign/get/variation-stats` and never reused. If such variants exist,
  the UI warns that a write may drop them.
- **Campaign status**: the API has no `DRAFT` status (a never-launched campaign
  comes back as `INACTIVE`), and `INACTIVE` isn't accepted by the `status=` query
  filter — so campaigns are fetched unfiltered and bucketed client-side into
  Active / Draft / Paused / Completed, with a "show all" escape hatch.

### Paste format

Variants are split on `VARIANT n — name` headers; the `═══` rule lines are
decoration and ignored. Blank-line-separated paragraphs become `<p>` blocks, and
spintax (`{{Random | … }}`) and Liquid (`{% if … %}`) pass through untouched.
If no headers are present, the paste is split on the rule lines instead.

## How Remove Inboxes works

Plusvibe has no "find inboxes by domain" endpoint, so the tool:

1. **Scans in the browser** — lists every inbox across the selected workspaces
   (`/account/list`, paginated + throttled) and builds a `domain → inboxes`
   index. This is one pass over your inventory (seconds to ~2 min), independent
   of how many domains you paste.
2. **Previews** — shows, per pasted domain, how many inboxes match and in which
   workspace(s), the grand total to delete, and which domains weren't found.
   Nothing is deleted yet; you arm the delete by typing the exact inbox count.
3. **Deletes as a background job** — on confirm, the inbox list is handed to a
   **server-side job** (`POST /account/delete` per inbox) that keeps running
   after you close the app. Deletions across all jobs share one **global rate
   limiter** (~4.5/s) to stay under Plusvibe's 5 req/s cap.
4. **Reports** — jobs are persisted and shown in a Jobs panel with live progress
   (by domains processed) and a summary: domains removed, inboxes deleted,
   domains not found, and per-inbox errors (with copy/export).

Jobs are tagged with a fingerprint of your API key (the key itself is held in
memory only, **never written to disk**), so only a client using the same key
sees them. A run is naturally resumable — re-scanning only finds inboxes that
still exist, so an interrupted run continues safely.

Two workspaces are **unchecked by default** in the scope selector ("Ikoni
Digital Lead Nurturing + Duplicate Workspace" and "Inbox Warmup") — re-check
them anytime.

### Faster scans with the Email Infra sheet (optional)

Scanning every workspace is the slow part. If you keep an "Email Infra" Google
Sheet mapping each **domain → client**, sync it via the **Sync sheet** button
(top-right) — paste the sheet URL and tab name (default `📋 Domains`). Because
the sheet's Client value equals the Plusvibe **workspace name**, a scan then
resolves each pasted domain → client → workspace and lists **only those
workspaces** instead of all of them — turning a minute-plus scan into seconds
when your domains sit in one or a few workspaces.

- Columns are matched **by header name** (`Domain`, `Client`), so column order
  can change.
- The sheet must be shared as **"anyone with the link can view"** (read
  server-side via its public CSV export — no Google login).
- **Full-scan sheet misses** (on by default) falls back to scanning the
  remaining workspaces for any pasted domain the sheet can't place, so nothing
  is silently missed. Turn it off to trust the sheet fully for maximum speed.
- The deletion phase is unchanged — the sheet only speeds up finding the
  inboxes, not the rate-limited deletes.

### The ESP app (`ESP_APP_URL`, `ESP_APP_PASSWORD`)

**Create all types** (with "activate" ticked) and **Add more leads** run as one
workspace flow:

1. Every running parent campaign in the workspace is paused (sub-sequences get
   no call of their own).
2. The campaigns are built and the leads sorted, moved and split as usual, and
   the pools tagged.
3. The ESP Matching & Campaign Limits app's **Manual Run** is started for the
   workspace and waited for (behind any run it is already doing). It counts
   paused and draft campaigns, so it sees the workspace as it is about to run.
4. Every parent campaign that isn't running is launched (archived ones aside).

A failure part-way still ends with steps 3 and 4, so the workspace isn't left
paused. Stopping the job launches the campaigns it paused again and does
nothing else.

Set `ESP_APP_URL` to the ESP app's address and `ESP_APP_PASSWORD` to its
`APP_PASSWORD` (if it has one) on this service. Without them step 3 is reported
as not done and the page warns before starting.

### Job storage (`JOBS_DIR`) — important for redeploys

Both background-job tools (**Remove Inboxes** and **Remove 50 Inboxes from
Domain**) write their records as JSON under a shared base directory, `JOBS_DIR`
(default `./.jobs-data`), each in its own subfolder (`bulk-delete/`,
`remove-50/`).

Jobs run **inside the web process**. That means:

- Closing the browser tab is fine — the job keeps running on the server.
- A **redeploy or container restart is not** — Railway replaces the container
  (SIGTERM → new container with a fresh filesystem), which **stops the running
  job**. Without a persistent volume the records are also wiped, so the job
  disappears entirely.

**To make jobs durable across redeploys, mount a
[Railway volume](https://docs.railway.app/reference/volumes):**

1. Service → **Settings → Volumes → New Volume**, mount path e.g. `/data`.
2. Service → **Variables** → add `JOBS_DIR=/data/jobs`.
3. Redeploy.

With the volume, a job that gets killed by a deploy is preserved and shown as
**Interrupted** (with its last-known progress) instead of vanishing. On SIGTERM
the app also flushes any running job to disk as interrupted before exiting.

**Recovering an interrupted job:** deletions are idempotent — an inbox that was
already removed is treated as "already gone (skipped)". So to finish an
interrupted **Remove Inboxes** job, just re-scan the same domain list and start
again; for **Remove 50**, reload the preview and start again. Only the remaining
inboxes are acted on.

**Best practice:** avoid deploying while a large job is running — the deploy will
stop it. Kick off big trims when you're not about to push changes.

## How Find Burned Domains & Inboxes works

Microsoft is judged **domain by domain** (a tenant's mailboxes burn together)
and Google **inbox by inbox**. Each row is compared with the **rest of its own
workspace on the same provider**, never with one fixed bar for everyone: which
client a domain sends for decides most of its reply rate, so a fixed bar burns
every domain of a client whose leads reply less and misses weak domains of a
client whose leads reply more.

A row is **burned** when, over the window:

- it has at least the minimum sends (default **750** per Microsoft domain,
  **300** per Google inbox),
- it has at least **14 days** of outreach (counted from its first send in the
  window, read from Plusvibe's daily chart), and
- its reply rate including OOO is under **50%** of the rest of the workspace's,
  **and** its real reply rate is under 50% of theirs too.

Rows that miss a minimum, or whose workspace has too little else on that
provider to compare with, are listed as not judged rather than burned. All
three numbers are saved per provider on the page.

### The weekly check

Every **Monday at 06:00 Helsinki** the server scans both providers in every
workspace over the 30 days that ended yesterday, with `PLUSVIBE_API_KEY`. It is
off until switched on, and has two modes:

- **Report only** — the scans appear on the page; nothing is changed.
- **Remove automatically** — each scan's burned rows then go through the same
  removal as the Remove button: recorded in the Email Infrastructure sheet
  first, then their inboxes deleted. It is never run on a scan that didn't
  finish cleanly, or when more than 20% of what a scan judged came out burned.

Switching it on midweek waits for next Monday; **Run now** runs it at once.
A week is marked as run when the run starts, so a restart mid-run never repeats
deletions — the run shows as interrupted instead.

## How TLD Performance Tracking works

A report covers one calendar month. It reads every workspace's inboxes and
their figures for the month from Plusvibe, groups them by sending domain, and
tags each domain with its registrar — the **Domain Host** in 📋 Domains, else
the platform tag most of its inboxes carry, else the Blocked Domains record.
Blocks are the domains the Blocked Domains automation caught in the month.

Each domain ending × registrar combo gets:

- **reply rate** — real replies (no OOO) over emails sent
- **vs its clients** — its replies over what its domains would have had at
  their own clients' rate on the same mailbox provider. Which client a domain
  sends for decides most of its reply rate, so this is what compares combos
  fairly
- **blocked / block rate** — out of the domains that sent or were blocked

Ratings, fixed so the answer is the same every month: **Buy** (15+ domains
across 3+ clients, at or above its clients, none blocked), **OK** (within 10%,
under 2% blocked), **Avoid** (20%+ below, or 5%+ blocked), **Caution** in
between, **Too little data** under the minimums. Registrars no longer bought
from (Spaceship, Porkbun by default) and Unknown platform are never listed
under Buy these. The minimums and that list are editable under Rules.

On the **1st of every month at 06:00 Helsinki** it makes the report for the
month before with `PLUSVIBE_API_KEY`, and — when a sheet is set — rewrites one
tab of it (created if missing). The sheet must be shared with the service
account as an Editor.

## How Domain Performance Monitoring works

Plusvibe's [Get email account stats for a date range](https://developer.plusvibe.ai/get-email-account-stats-for-a-date-range-38494510e0)
endpoint accepts a `domain` filter. The tool:

1. Lists every email account in the selected workspace (`/account/list`) and
   derives the unique **sending domains** from the addresses.
2. Fetches workspace-level totals once for the summary cards and the default chart.
3. Fans out one `email-stats?domain=…` call **per domain**, throttled client-side
   to stay under the Plusvibe rate limit (5 req/s), filling the table in as each
   result arrives.

You can optionally filter by recipient inbox provider (Google / Microsoft / Other),
sort every column, click a domain to focus the chart on it, and export the table
to CSV.

## Tech stack

- **Next.js 14** (App Router) + **TypeScript**
- **Tailwind CSS** for styling (light + dark themes)
- **Recharts** for charts
- Server-side **route handlers** proxy every Plusvibe call so the API key never
  ships in the browser bundle

## API key handling

The Plusvibe API key grants access to **all workspaces** on the account, so it is
treated as a secret:

- Enter it once in the app (**Connect** button, top-right). It is stored only in
  your browser's `localStorage` and forwarded to this app's own server routes via
  a header, which then call Plusvibe with `x-api-key`.
- Alternatively, set `PLUSVIBE_API_KEY` as a server environment variable to
  pre-configure a default key (used when a request doesn't supply one). Handy for
  a single-user Railway deployment.

Get a key under **Settings → API access** in Plusvibe (Business plan required).

## Local development

```bash
npm install
cp .env.example .env   # optional: set PLUSVIBE_API_KEY
npm run dev            # http://localhost:3000
```

Production build:

```bash
npm run build
npm run start
```

## Deploying to Railway

This repo is ready for [Railway](https://railway.app):

1. Create a new project → **Deploy from GitHub repo** and pick this repository.
2. Railway auto-detects Next.js (Nixpacks). `railway.json` pins the build/start
   commands (`npm run build` / `npm run start`).
3. Railway injects `PORT`; `next start` binds to it automatically.
4. (Optional) Add a `PLUSVIBE_API_KEY` variable under the service's **Variables**
   tab to pre-configure a default key. Otherwise users enter their own in the UI.

That's it — no other configuration required.

## Adding a new tool

1. Add an entry to `TOOLS` in `src/lib/tools.tsx` (set `status: "active"`).
2. Create `src/app/tools/<slug>/page.tsx` and build the tool UI.
3. Reuse the Plusvibe proxy routes under `src/app/api/plusvibe/` (or add new ones)
   and the client helpers in `src/lib/api-client.ts`.

## Project structure

```
src/
├── app/
│   ├── page.tsx                       # tool-picker landing
│   ├── layout.tsx, globals.css        # shell + design tokens
│   ├── api/plusvibe/                  # server-side proxy routes
│   │   ├── workspaces/route.ts        #   GET /authenticate
│   │   ├── accounts/route.ts          #   GET /account/list (paginated)
│   │   └── email-stats/route.ts       #   GET /account/email-stats
│   └── tools/domain-performance/      # the first tool
├── components/                        # header, dialog, cards, icons, theme…
└── lib/                               # API client, formatting, throttling, types
```
