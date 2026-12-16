import { NextResponse } from "next/server";
import { requireAccountKey } from "@/lib/plusvibe-server";
import { errorResponse } from "@/lib/api-response";
import { deleteIndustry, IndustryError, loadIndustries, upsertIndustry } from "@/lib/campaign-types/industries-store";

export const dynamic = "force-dynamic";

// GET /api/campaign-types/industries -> { industries }
export async function GET(request: Request) {
  try {
    await requireAccountKey(request);
    return NextResponse.json({ industries: await loadIndustries() });
  } catch (err) {
    return errorResponse(err);
  }
}

// PUT /api/campaign-types/industries  { name, segments, noSegment?, previousName? } -> { industries, saved }
// previousName renames the industry saved under it.
export async function PUT(request: Request) {
  try {
    await requireAccountKey(request);
    const body = (await request.json().catch(() => ({}))) as { name?: unknown; segments?: unknown; noSegment?: unknown; families?: unknown; previousName?: unknown; roleSplit?: unknown };
    return NextResponse.json(
      await upsertIndustry({
        name: String(body.name ?? ""),
        segments: Array.isArray(body.segments) ? body.segments.map((s) => String(s ?? "")) : [],
        noSegment: typeof body.noSegment === "string" ? body.noSegment : null,
        previousName: typeof body.previousName === "string" ? body.previousName : null,
        roleSplit: typeof body.roleSplit === "boolean" ? body.roleSplit : null,
        ...(body.families && typeof body.families === "object" && !Array.isArray(body.families)
          ? { families: Object.fromEntries(Object.entries(body.families as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")])) }
          : {}),
      })
    );
  } catch (err) {
    if (err instanceof IndustryError) return NextResponse.json({ error: err.message }, { status: 400 });
    return errorResponse(err);
  }
}

// DELETE /api/campaign-types/industries?name=… -> { industries }
export async function DELETE(request: Request) {
  try {
    await requireAccountKey(request);
    const name = new URL(request.url).searchParams.get("name") ?? "";
    return NextResponse.json({ industries: await deleteIndustry(name) });
  } catch (err) {
    return errorResponse(err);
  }
}
