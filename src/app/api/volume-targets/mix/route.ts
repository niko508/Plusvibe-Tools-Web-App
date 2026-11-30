import { NextResponse } from "next/server";
import { requireAccountKey } from "@/lib/plusvibe-server";
import { errorResponse } from "@/lib/api-response";
import { measureMix } from "@/lib/volume-targets/mix";
import { saveMeasured } from "@/lib/volume-targets/store";

export const dynamic = "force-dynamic";

// POST /api/volume-targets/mix  → { client }
//   Body: { workspaceId }
//
// Measures one client's lead mix from its sending history and keeps it. One
// workspace a call — three reads — so the page can show its progress and a
// failure costs one client, not the batch.
export async function POST(request: Request) {
  try {
    const apiKey = await requireAccountKey(request);
    const body = (await request.json()) as { workspaceId?: unknown };
    const workspaceId = typeof body?.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!workspaceId) return NextResponse.json({ error: "Say which workspace to measure." }, { status: 400 });
    const measured = await measureMix(apiKey, workspaceId);
    const targets = await saveMeasured(workspaceId, measured);
    return NextResponse.json({ client: targets[workspaceId] });
  } catch (err) {
    return errorResponse(err);
  }
}
