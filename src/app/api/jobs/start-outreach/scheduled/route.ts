import { NextResponse } from "next/server";
import { requireAccountKey } from "@/lib/plusvibe-server";
import { errorResponse } from "@/lib/api-response";
import { listSwitches } from "@/lib/jobs/outreach-schedule";
import { week1Of } from "@/lib/jobs/start-outreach";
import { parseOutreachSettings } from "@/lib/start-outreach/plan";

export const dynamic = "force-dynamic";

// GET /api/jobs/start-outreach/scheduled → { switches }
//
// Every booked week 2 switch, soonest first. Not scoped by key: a switch runs
// on the server's own key at six in the morning, so it belongs to the install
// rather than to whoever happens to be looking.
//
// Each category carries `fromRows` — week 1 as the batch applied it — so the
// page can say what the switch changes from. Switches booked since week 1 was
// stored on them use that; older ones are filled in from their run, while the
// run is still kept.
export async function GET(request: Request) {
  try {
    await requireAccountKey(request);
    const switches = await listSwitches();
    const runs = new Map<string, Awaited<ReturnType<typeof week1Of>>>();
    const out = [];
    for (const s of switches) {
      if (s.categories.some((c) => !c.from) && !runs.has(s.jobId)) runs.set(s.jobId, await week1Of(s.jobId));
      out.push({
        ...s,
        categories: s.categories.map((c) => ({
          ...c,
          fromRows: c.from ? parseOutreachSettings(c.from).summary : runs.get(s.jobId)?.get(c.category) ?? undefined,
        })),
      });
    }
    return NextResponse.json({ switches: out });
  } catch (err) {
    return errorResponse(err);
  }
}
