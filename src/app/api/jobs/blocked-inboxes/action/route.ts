import { NextResponse } from "next/server";
import { requireAccountKey } from "@/lib/plusvibe-server";
import { errorResponse } from "@/lib/api-response";
import {
  checkWatchNow,
  confirmAllDomainInboxes,
  decideWatch,
  intakeWatch,
  confirmAllInboxes,
  confirmDomainInboxes,
  confirmInbox,
  dismissDomainInboxes,
  intakeGoogleStop,
  dismissInbox,
  hideInboxDomain,
  intakeInbox,
  intakeTenantBlock,
  removeInboxJob,
} from "@/lib/jobs/blocked-inboxes";

export const dynamic = "force-dynamic";

// POST /api/jobs/blocked-inboxes/action
// Body: { action: "confirm" | "dismiss" | "remove", jobId }
//     | { action: "confirm-all" }
//     | { action: "confirm-domain" | "dismiss-domain", domain } — every inbox a domain block stopped
//     | { action: "confirm-all-domains" } — every waiting inbox of every blocked domain
//     | { action: "google-stop", domain } — tag a domain's inboxes No Sending to Google now
//     | { action: "check", email }   — run one inbox by hand, as Clay would
//     | { action: "tenant-block", domain } — block a whole domain by hand
//     | { action: "hide-domain", domain }  — take a domain's card off Home
//     | { action: "watch", domain } — watch a listed domain by hand
//     | { action: "watch-check" | "watch-remove" | "watch-keep", domain }
//
// Like the list, the log is shared rather than per key, so a valid key is
// what gates it; the work itself runs with the server's own key.
export async function POST(request: Request) {
  try {
    await requireAccountKey(request);
    const body = (await request.json().catch(() => ({}))) as { action?: string; jobId?: string; email?: string; domain?: string };
    switch (body.action) {
      case "confirm":
      case "dismiss":
      case "remove": {
        if (!body.jobId) return NextResponse.json({ error: "jobId is required" }, { status: 400 });
        const fn = body.action === "confirm" ? confirmInbox : body.action === "dismiss" ? dismissInbox : removeInboxJob;
        const ok = await fn(body.jobId);
        if (!ok) return NextResponse.json({ error: "That inbox can't do that right now." }, { status: 409 });
        return NextResponse.json({ ok });
      }
      case "confirm-all":
        return NextResponse.json({ ok: true, deleting: await confirmAllInboxes() });
      case "confirm-all-domains": {
        const r = await confirmAllDomainInboxes();
        return NextResponse.json({ ok: true, deleting: r.inboxes, domains: r.domains });
      }
      case "confirm-domain":
      case "dismiss-domain": {
        if (!body.domain) return NextResponse.json({ error: "domain is required" }, { status: 400 });
        const n = await (body.action === "confirm-domain" ? confirmDomainInboxes : dismissDomainInboxes)(body.domain);
        return NextResponse.json({ ok: true, inboxes: n });
      }
      case "google-stop": {
        const r = await intakeGoogleStop({ domain: body.domain, email: body.email, source: "manual", force: true });
        if (r.outcome === "invalid") return NextResponse.json({ error: r.reason }, { status: 400 });
        return NextResponse.json({ ok: true, outcome: r.outcome, domain: r.domain });
      }
      case "check": {
        const r = await intakeInbox({ email: body.email, source: "manual" });
        if (r.outcome === "invalid") return NextResponse.json({ error: r.reason }, { status: 400 });
        return NextResponse.json({ ok: true, outcome: r.outcome, jobId: r.job.id });
      }
      case "hide-domain": {
        if (!body.domain) return NextResponse.json({ error: "domain is required" }, { status: 400 });
        const ok = await hideInboxDomain(body.domain);
        if (!ok) return NextResponse.json({ error: "That domain can't be removed right now." }, { status: 409 });
        return NextResponse.json({ ok });
      }
      case "watch": {
        const r = await intakeWatch({ domain: body.domain, email: body.email, source: "manual" });
        if (r.outcome === "invalid") return NextResponse.json({ error: r.reason }, { status: 400 });
        return NextResponse.json({ ok: true, outcome: r.outcome, domain: r.domain });
      }
      case "watch-check":
      case "watch-remove":
      case "watch-keep": {
        if (!body.domain) return NextResponse.json({ error: "domain is required" }, { status: 400 });
        const ok =
          body.action === "watch-check" ? await checkWatchNow(body.domain) : await decideWatch(body.domain, body.action === "watch-remove" ? "remove" : "keep");
        if (!ok) return NextResponse.json({ error: "That domain can't do that right now." }, { status: 409 });
        return NextResponse.json({ ok });
      }
      case "tenant-block": {
        const r = await intakeTenantBlock({ domain: body.domain, email: body.email, source: "manual" });
        if (r.outcome === "invalid") return NextResponse.json({ error: r.reason }, { status: 400 });
        return NextResponse.json({ ok: true, outcome: r.outcome, domain: r.domain });
      }
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err) {
    return errorResponse(err);
  }
}
