import "server-only";

import { plusvibeGet } from "@/lib/plusvibe-server";
import { acquireSlot } from "@/lib/jobs/rate-limit";
import { mixWindow, type MeasuredMix } from "./targets";

// Reads a client's lead mix from Plusvibe's sending history: the new leads
// contacted over the window, by where the recipient's mail is hosted.
//
// The history rather than the leads in the workspace, because Plusvibe only
// lists the leads that are still there — a campaign that was archived or
// cleared takes its leads with it, and a client's last month of uploads is
// not its targeting. The stats outlive the campaigns.

const RECIPIENTS = {
  google: "GOOGLE_WORKSPACE",
  microsoft: "MICROSOFT365",
  other: "REGULAR_ACCOUNT",
} as const;

const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

export async function measureMix(apiKey: string, workspaceId: string, now = new Date()): Promise<MeasuredMix> {
  const { from, to } = mixWindow(now);
  const out = { google: 0, microsoft: 0, other: 0 };
  for (const [side, provider] of Object.entries(RECIPIENTS) as [keyof typeof out, string][]) {
    await acquireSlot();
    const data = await plusvibeGet<{ header?: Record<string, unknown> }>({
      apiKey,
      path: "/account/email-stats",
      query: { workspace_id: workspaceId, start_date: from, end_date: to, recp_provider: provider },
    });
    const header = data?.header ?? {};
    // New leads contacted is the lead count; contacts would count a lead once
    // for every day it was written to.
    out[side] = count(header.total_new_lead_contacted_count ?? header.total_contacted_count);
  }
  return { ...out, from, to, at: now.getTime() };
}
