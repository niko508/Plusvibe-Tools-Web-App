import { NextResponse } from "next/server";
import { requireAccountKey } from "@/lib/plusvibe-server";
import { errorResponse } from "@/lib/api-response";
import { inboxesOn, startAutomatedOutreach } from "@/lib/start-outreach/auto";

export const dynamic = "force-dynamic";

// POST /api/jobs/start-outreach/allocate
// Body: { sourceWorkspaceId, moves: [{ destWorkspaceId, domains, emails }] }
//
// One batch shared between several clients: a Start Outreach run is queued
// for each move, built the way the automated route builds one — the saved
// week 1 / week 2 numbers per category, the destination's saved signature
// details (else the source's), the active tag, the TLD / platform tags and
// the sheet update. Only the addresses given move, so an inbox on one of the
// domains that is not ready yet stays where it is.
//
// The runs queue behind one another like any others and show on the page.
// One move failing to start does not stop the rest: each reports its own
// outcome, because by then the earlier ones are already queued.
const MAX_MOVES = 100;
const MAX_DOMAINS = 5000;
const MAX_EMAILS = 20000;

export async function POST(request: Request) {
  try {
    const apiKey = await requireAccountKey(request);
    const body = (await request.json().catch(() => ({}))) as { sourceWorkspaceId?: unknown; moves?: unknown };
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const list = (v: unknown, max: number) => (Array.isArray(v) ? v : []).map(str).filter(Boolean).slice(0, max);
    const sourceWorkspaceId = str(body.sourceWorkspaceId);
    const moves = (Array.isArray(body.moves) ? body.moves : []).slice(0, MAX_MOVES).map((m) => {
      const r = (m ?? {}) as Record<string, unknown>;
      return { destWorkspaceId: str(r.destWorkspaceId), domains: list(r.domains, MAX_DOMAINS), emails: list(r.emails, MAX_EMAILS) };
    });
    if (!sourceWorkspaceId) return NextResponse.json({ error: "Say which workspace the inboxes are warming in." }, { status: 400 });
    if (moves.length === 0) return NextResponse.json({ error: "There is nothing to move." }, { status: 400 });

    // The same inbox in two moves would be promised to two clients.
    const seen = new Set<string>();
    for (const m of moves) {
      if (!m.destWorkspaceId || m.domains.length === 0 || m.emails.length === 0) {
        return NextResponse.json({ error: "Every move needs a client, its domains and its inboxes." }, { status: 400 });
      }
      if (m.destWorkspaceId === sourceWorkspaceId) {
        return NextResponse.json({ error: "A client cannot be the workspace the inboxes are warming in." }, { status: 400 });
      }
      for (const e of m.emails) {
        const key = e.toLowerCase();
        if (seen.has(key)) return NextResponse.json({ error: `${e} is in more than one move.` }, { status: 400 });
        seen.add(key);
      }
    }

    // The warming workspace is read ONCE, before anything moves. The first run
    // starts emptying it straight away, and a list read a page at a time while
    // it shortens skips inboxes — which left part of a domain behind.
    const lower = (v: string) => v.toLowerCase();
    const sourceInboxes = await inboxesOn(apiKey, sourceWorkspaceId, new Set(moves.flatMap((m) => m.domains.map(lower))));

    const results = [];
    for (const m of moves) {
      try {
        const r = await startAutomatedOutreach(apiKey, {
          sourceWorkspaceId,
          destWorkspaceId: m.destWorkspaceId,
          domains: m.domains,
          onlyEmails: m.emails,
          sourceInboxes,
        });
        results.push({ destWorkspaceId: m.destWorkspaceId, jobId: r.jobId, inboxes: r.inboxes, signaturesFrom: r.signaturesFrom });
      } catch (err) {
        results.push({ destWorkspaceId: m.destWorkspaceId, error: err instanceof Error ? err.message : "Could not start this run." });
      }
    }
    return NextResponse.json({ results });
  } catch (err) {
    return errorResponse(err);
  }
}
