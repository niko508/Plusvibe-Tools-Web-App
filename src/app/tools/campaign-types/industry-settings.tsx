"use client";

import { useMemo, useState } from "react";
import { ApiClientError, deleteIndustry, saveIndustry } from "@/lib/api-client";
import { MAX_INDUSTRY_SEGMENTS, findIndustry, type Industry } from "@/lib/campaign-types/industries";
import { formatNumber } from "@/lib/format";
import { Spinner } from "@/components/ui";
import { AlertIcon, CheckIcon } from "@/components/icons";

// Campaign Types → Settings: the saved verticals (industries) and their
// segments, edited on their own — no workspace or source campaign needed.
//
// These are the same saved industries the Industry field on the other tabs
// picks from, so a vertical set up here fills in its segments there, and a run
// started there still saves what it used.

const key = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const errMessage = (err: unknown) =>
  err instanceof ApiClientError || err instanceof Error ? err.message : "Something went wrong.";

interface Draft {
  /** The name it is saved under now; null for a new one. */
  original: string | null;
  name: string;
  segments: string[];
  noSegment: string;
  roleSplit: boolean;
}

const draftOf = (i: Industry): Draft => ({ original: i.name, name: i.name, segments: [...i.segments], noSegment: i.noSegment ?? "", roleSplit: i.roleSplit === true });
const NEW: Draft = { original: null, name: "", segments: ["", "", ""], noSegment: "", roleSplit: true };

export function IndustrySettings({
  industries,
  onIndustries,
}: {
  industries: Industry[];
  onIndustries: (list: Industry[]) => void;
}) {
  const [filter, setFilter] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  const sorted = useMemo(
    () =>
      [...industries]
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
        .filter((i) => !filter.trim() || key(i.name).includes(key(filter)) || i.segments.some((s) => key(s).includes(key(filter)))),
    [industries, filter]
  );

  function open(d: Draft) {
    setDraft(d);
    setError(null);
    setSavedNote(null);
  }

  const cleanSegments = (d: Draft) => d.segments.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  const dupes = (d: Draft) => {
    const seen = new Set<string>();
    const out = new Set<string>();
    for (const s of cleanSegments(d)) {
      if (seen.has(key(s))) out.add(s);
      seen.add(key(s));
    }
    return [...out];
  };
  const clash = draft && draft.name.trim() ? findIndustry(industries, draft.name) : undefined;
  const clashes = !!draft && !!clash && (draft.original === null || key(clash.name) !== key(draft.original));
  const canSave = !!draft && draft.name.trim() !== "" && !clashes && dupes(draft).length === 0 && !saving;

  async function save() {
    if (!draft || !canSave) return;
    setSaving(true);
    setError(null);
    try {
      const segments = cleanSegments(draft);
      const r = await saveIndustry({
        name: draft.name,
        segments,
        noSegment: segments.some((s) => key(s) === key(draft.noSegment)) ? draft.noSegment : null,
        previousName: draft.original,
        roleSplit: draft.roleSplit,
      });
      onIndustries(r.industries);
      setSavedNote(`Saved "${r.saved.name}" with ${formatNumber(r.saved.segments.length)} segment${r.saved.segments.length === 1 ? "" : "s"}.`);
      setDraft(null);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function remove(name: string) {
    if (!window.confirm(`Delete the vertical "${name}" and its saved segments?\n\nNo campaign or lead in Plusvibe changes.`)) return;
    setSaving(true);
    setError(null);
    try {
      onIndustries((await deleteIndustry(name)).industries);
      if (draft?.original && key(draft.original) === key(name)) setDraft(null);
      setSavedNote(`Deleted "${name}".`);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const setSeg = (i: number, v: string) => setDraft((d) => d && { ...d, segments: d.segments.map((s, j) => (j === i ? v : s)) });
  const moveSeg = (i: number, by: number) =>
    setDraft((d) => {
      if (!d) return d;
      const j = i + by;
      if (j < 0 || j >= d.segments.length) return d;
      const segs = [...d.segments];
      [segs[i], segs[j]] = [segs[j], segs[i]];
      return { ...d, segments: segs };
    });

  return (
    <div className="space-y-4" data-industry-settings>
      <p className="text-xs text-muted-foreground">
        The verticals and their segments, set up without picking a workspace or a source campaign. The Industry field on
        the other tabs picks from this same list, so a vertical saved here fills in its segments there.
      </p>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
          <AlertIcon size={15} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {savedNote && !draft && (
        <p className="flex items-center gap-1.5 text-xs text-success">
          <CheckIcon size={13} />
          {savedNote}
        </p>
      )}

      {draft ? (
        <div className="space-y-4 rounded-xl border border-accent/40 p-4" data-industry-editor>
          <h3 className="text-sm font-semibold">{draft.original ? `Edit "${draft.original}"` : "New vertical"}</h3>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="ind-name">
              Vertical name
            </label>
            <input
              id="ind-name"
              className={`pv-input max-w-md ${clashes ? "border-danger" : ""}`}
              placeholder="e.g. Landscaping"
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              autoFocus
              data-industry-name
            />
            <p className="mt-1 text-[11px] text-muted-foreground">
              {clashes
                ? `There is already a vertical called "${clash!.name}". Edit that one instead.`
                : "Campaigns are matched to it by name: \"Landscaping - AI SEO & GEO - tree service (November)\" belongs to Landscaping."}
            </p>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">
                Segments ({formatNumber(cleanSegments(draft).length)} of {MAX_INDUSTRY_SEGMENTS} at most)
              </span>
            </div>
            <div className="space-y-2">
              {draft.segments.map((s, i) => (
                <div key={i} className="flex items-center gap-2" data-industry-segment-row>
                  <span className="w-5 text-right text-[11px] tabular-nums text-muted-foreground">{i + 1}</span>
                  <input
                    className={`pv-input max-w-md ${dupes(draft).some((d) => key(d) === key(s)) ? "border-danger" : ""}`}
                    placeholder={`Segment ${i + 1}`}
                    value={s}
                    onChange={(e) => setSeg(i, e.target.value)}
                    data-industry-segment
                  />
                  <button type="button" className="pv-btn-ghost px-2 text-xs" onClick={() => moveSeg(i, -1)} disabled={i === 0} aria-label="Move up">
                    ↑
                  </button>
                  <button
                    type="button"
                    className="pv-btn-ghost px-2 text-xs"
                    onClick={() => moveSeg(i, 1)}
                    disabled={i === draft.segments.length - 1}
                    aria-label="Move down"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="pv-btn-ghost px-2 text-xs hover:text-danger"
                    onClick={() => setDraft({ ...draft, segments: draft.segments.filter((_, j) => j !== i) })}
                    aria-label={`Remove segment ${i + 1}`}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            {dupes(draft).length > 0 && (
              <p className="mt-1 text-[11px] text-danger">The same segment is in twice: {dupes(draft).join(", ")}.</p>
            )}
            <button
              type="button"
              className="pv-chip mt-2 disabled:opacity-50"
              disabled={draft.segments.length >= MAX_INDUSTRY_SEGMENTS}
              onClick={() => setDraft({ ...draft, segments: [...draft.segments, ""] })}
              data-industry-add-segment
            >
              + Add segment
            </button>
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              Each segment is the value in the leads&apos; Segment field. On the other tabs, a segment fills in the campaign
              whose name contains it when exactly one picked original does.
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="ind-nosegment">
              Leads with no segment go to
            </label>
            <select
              id="ind-nosegment"
              className="pv-input max-w-md"
              value={cleanSegments(draft).some((s) => key(s) === key(draft.noSegment)) ? draft.noSegment : ""}
              onChange={(e) => setDraft({ ...draft, noSegment: e.target.value })}
              data-industry-nosegment
            >
              <option value="">Leave them where they are</option>
              {cleanSegments(draft).map((s) => (
                <option key={s} value={s}>
                  The {s} campaign
                </option>
              ))}
            </select>
          </div>

          <label className="flex items-start gap-2 text-sm" data-industry-rolesplit>
            <input type="checkbox" className="mt-1 accent-accent" checked={draft.roleSplit} onChange={(e) => setDraft({ ...draft, roleSplit: e.target.checked })} />
            <span>
              Split by Owner / Marketing
              <span className="block text-[11px] text-muted-foreground">
                Separate (O) and (M) campaigns by the leads&apos; job_title_category. Leave off for verticals that aren&apos;t split, such as local ones.
              </span>
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="pv-btn-primary disabled:opacity-50" disabled={!canSave} onClick={() => void save()} data-industry-save>
              {saving ? <Spinner /> : <CheckIcon size={16} />}
              {draft.original ? "Save changes" : "Add vertical"}
            </button>
            <button type="button" className="pv-btn-ghost text-sm" onClick={() => setDraft(null)} disabled={saving}>
              Cancel
            </button>
            {draft.original && (
              <button
                type="button"
                className="pv-btn-ghost ml-auto text-sm text-danger"
                onClick={() => void remove(draft.original!)}
                disabled={saving}
              >
                Delete vertical
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="pv-btn-primary" onClick={() => open({ ...NEW, segments: [...NEW.segments] })} data-industry-new>
            + New vertical
          </button>
          <input
            className="pv-input max-w-xs"
            placeholder="Filter verticals or segments…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            aria-label="Filter verticals"
          />
          <span className="text-xs text-muted-foreground">
            {formatNumber(industries.length)} vertical{industries.length === 1 ? "" : "s"} saved
          </span>
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Vertical</th>
              <th className="px-3 py-2 text-left font-medium">Segments</th>
              <th className="px-3 py-2 text-left font-medium">Owner / Marketing</th>
              <th className="px-3 py-2 text-left font-medium">No segment goes to</th>
              <th className="px-3 py-2 text-right font-medium" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {sorted.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-sm text-muted-foreground">
                  {industries.length === 0 ? "No verticals saved yet. Add the first one." : "No vertical matches the filter."}
                </td>
              </tr>
            ) : (
              sorted.map((i) => (
                <tr
                  key={i.name}
                  className={`hover:bg-muted/40 ${draft?.original && key(draft.original) === key(i.name) ? "bg-accent/5" : ""}`}
                  data-industry-row={i.name}
                >
                  <td className="px-3 py-2 font-medium">{i.name}</td>
                  <td className="px-3 py-2">
                    {i.segments.length === 0 ? (
                      <span className="text-xs text-muted-foreground">none yet</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {i.segments.map((s) => (
                          <span key={s} className="pv-chip text-[11px]">
                            {s}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs">{i.roleSplit ? "Split" : <span className="text-muted-foreground">Not split</span>}</td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">{i.noSegment ?? "stay where they are"}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <button type="button" className="pv-btn-ghost text-xs" onClick={() => open(draftOf(i))} disabled={saving} data-industry-edit>
                      Edit
                    </button>
                    <button
                      type="button"
                      className="pv-btn-ghost text-xs hover:text-danger"
                      onClick={() => void remove(i.name)}
                      disabled={saving}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
