import { NextResponse } from "next/server";
import { requireAccountKey } from "@/lib/plusvibe-server";
import { errorResponse } from "@/lib/api-response";
import { loadTargets, saveTyped } from "@/lib/volume-targets/store";
import { normalizeClient, type ClientTarget } from "@/lib/volume-targets/targets";

export const dynamic = "force-dynamic";

// GET  /api/volume-targets  → { targets }
// PUT  /api/volume-targets  → { targets }
//   Body: { clients: { [workspaceId]: { target, googleShare } } }
//
// Only the typed numbers are taken from the body. What was measured is
// written by /api/volume-targets/mix alone, so a stale form cannot undo it.
export async function GET(request: Request) {
  try {
    await requireAccountKey(request);
    return NextResponse.json({ targets: await loadTargets() });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    await requireAccountKey(request);
    const body = (await request.json()) as { clients?: unknown };
    if (!body || typeof body.clients !== "object" || body.clients === null) {
      return NextResponse.json({ error: "Send the targets to save." }, { status: 400 });
    }
    const typed: Record<string, Pick<ClientTarget, "target" | "googleShare">> = {};
    for (const [id, raw] of Object.entries(body.clients as Record<string, unknown>)) {
      if (!id) continue;
      const c = normalizeClient(raw);
      typed[id] = { target: c.target, googleShare: c.googleShare };
    }
    return NextResponse.json({ targets: await saveTyped(typed) });
  } catch (err) {
    return errorResponse(err);
  }
}
