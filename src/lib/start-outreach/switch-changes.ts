// What a week 2 switch will change, field by field: from what week 1 set to
// what week 2 sets.
//
// The Scheduled page shows this so a switch reads as "Campaign emails 3 → 6 a
// day" before it lands at six in the morning, not only as "scheduled".
//
// A blank week 2 field leaves that setting alone, so it is not a change and
// is not listed. A week 1 value that is not known (an old switch whose run is
// no longer kept) is shown as unknown rather than guessed.
//
// Pure module — no API, no clock — so all of it is unit-tested.

import { parseOutreachSettings, type OutreachSettingsInput, type SettingsRow } from "./plan";

export interface FieldChange {
  key: string;
  label: string;
  /** Week 1's value as shown ("3 per day"), or null when it is not known. */
  from: string | null;
  to: string;
  /** False when both weeks say the same. */
  changed: boolean;
}

const real = (rows: SettingsRow[]) => rows.filter((r) => !r.key.endsWith("RampUp"));

export function switchChanges(fromRows: SettingsRow[] | undefined, to: OutreachSettingsInput): FieldChange[] {
  const before = new Map(real(fromRows ?? []).map((r) => [r.key, r.value]));
  return real(parseOutreachSettings(to).summary).map((r) => {
    const from = before.get(r.key) ?? null;
    return { key: r.key, label: r.label, from, to: r.value, changed: from !== r.value };
  });
}

/** The campaign emails a day change alone — the number the page leads with. */
export function limitChange(changes: FieldChange[]): FieldChange | null {
  return changes.find((c) => c.key === "campaignEmails") ?? null;
}

/** "3 → 6" when both are known, "? → 6" when week 1 is not, "6" when unchanged. */
export function changeInWords(c: FieldChange, unitless = false): string {
  const strip = (v: string) => (unitless ? v.replace(/ per day$/, "") : v);
  if (!c.changed) return strip(c.to);
  return `${c.from === null ? "?" : strip(c.from)} → ${strip(c.to)}`;
}
