"use client";

import type { CampaignSummary } from "@/lib/plusvibe-types";
import { ESP_SPLIT_MIN, ROLE_FIELD, ROLE_MIN, baseName, buildName } from "@/lib/campaign-types/build-plan";
import { POOL_TAGS } from "@/lib/campaign-types/pools";
import { formatNumber } from "@/lib/format";

// Create all types: what each original becomes. The split itself needs the
// leads, so it is worked out on the server when the run starts; this says the
// rules and shows the names the campaigns will have.

export function BuildRules({
  roleSplit,
  onRoleSplit,
  sources,
}: {
  roleSplit: boolean;
  onRoleSplit: (on: boolean) => void;
  sources: CampaignSummary[];
}) {
  const example = sources[0] ? baseName(sources[0].name) : "Manufacturing - metals - AI SEO/GEO (December)";
  const names = roleSplit
    ? [buildName(example, "google", "O"), buildName(example, "microsoft", "O"), buildName(example, "mixed", "M")]
    : [buildName(example, "google", null), buildName(example, "microsoft", null), buildName(example, "mixed", null)];

  return (
    <div className="space-y-3 rounded-xl border border-border p-3 sm:p-4" data-build-rules>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1 accent-accent" checked={roleSplit} onChange={(e) => onRoleSplit(e.target.checked)} data-role-split />
        <span>
          Split by Owner / Marketing
          <span className="block text-[11px] text-muted-foreground">
            By the leads&apos; <span className="font-mono">{ROLE_FIELD}</span>: MARKETING is Marketing, OWNER or empty is Owner. Saved with the
            vertical when the run starts.
          </span>
        </span>
      </label>

      <div className="text-xs text-muted-foreground">
        <div className="mb-1 font-medium text-foreground">What each original becomes</div>
        <ul className="list-disc space-y-0.5 pl-4">
          {roleSplit && (
            <li>
              Owner and Marketing each need {formatNumber(ROLE_MIN)} leads for a campaign of their own; a role short of that joins the
              other (120 Owner + 50 Marketing → one (O) campaign of 170).
            </li>
          )}
          <li>
            {formatNumber(ESP_SPLIT_MIN)}+ leads: split into 🟡 Google and 🔵 Microsoft campaigns. Fewer: one 🟡🔵 campaign with both.
          </li>
          <li>
            🟡 campaigns send from the <span className="font-mono">{POOL_TAGS.google.name}</span> inboxes, 🔵 from{" "}
            <span className="font-mono">{POOL_TAGS.microsoft.name}</span>, 🟡🔵 from both — each tagged the same way, ESP matching on.
          </li>
          <li>
            The original becomes the biggest campaign (renamed); the others are copies of it, so they start with its settings and
            sequence. Everything stays a draft: nothing is launched.
          </li>
          <li>No Opt Out or Signature campaigns.</li>
        </ul>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium">Names{sources[0] ? `, for ${sources[0].name}` : ""}</div>
        <div className="space-y-1">
          {names.map((n) => (
            <div key={n} className="truncate rounded-lg border border-border/70 px-2.5 py-1.5 font-mono text-xs">
              {n}
            </div>
          ))}
        </div>
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          Which of these are made depends on the leads. Remove &ldquo;NOT EDITED&rdquo; from a name once its copy is written.
        </p>
      </div>
    </div>
  );
}
