// Unit checks for what a week 2 switch changes, from → to. Imports the REAL
// module.
//
//   node scripts/check-switch-changes.mjs

import { importTs } from "./ts-loader.mjs";

let failures = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) console.log(`PASS  ${label}`);
  else {
    failures++;
    console.log(`FAIL  ${label}\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(want)}`);
  }
};

const { switchChanges, limitChange, changeInWords } = await importTs("@/lib/start-outreach/switch-changes");
const { parseOutreachSettings } = await importTs("@/lib/start-outreach/plan");

const week = (o) => ({ warmupEmails: "", campaignEmails: "", randomize: "", warmupReplyRate: "", intervalMinutes: "", ...o });
const w1 = week({ warmupEmails: "27", campaignEmails: "3", randomize: "10", warmupReplyRate: "35", intervalMinutes: "60" });
const w2 = week({ warmupEmails: "24", campaignEmails: "6", randomize: "10", warmupReplyRate: "35", intervalMinutes: "60" });
const rows1 = parseOutreachSettings(w1).summary;

const ch = switchChanges(rows1, w2);
eq("every week 2 field is listed, ramp-ups left out", ch.map((c) => c.key), ["warmupEmails", "campaignEmails", "randomize", "warmupReplyRate", "intervalMinutes"]);
eq("campaign emails 3 → 6", limitChange(ch), { key: "campaignEmails", label: "Campaign emails", from: "3 per day", to: "6 per day", changed: true });
eq("…in words, without the unit", changeInWords(limitChange(ch), true), "3 → 6");
eq("…with the unit", changeInWords(limitChange(ch)), "3 per day → 6 per day");
eq("a field both weeks agree on is not a change", ch.find((c) => c.key === "randomize").changed, false);
eq("…and reads as its one value", changeInWords(ch.find((c) => c.key === "intervalMinutes")), "60 minutes");

const blank2 = switchChanges(rows1, week({ campaignEmails: "8" }));
eq("a blank week 2 field leaves the setting alone, so it is not listed", blank2.map((c) => c.key), ["campaignEmails"]);

const unknown = switchChanges(undefined, w2);
eq("week 1 not known: from is null", limitChange(unknown).from, null);
eq("…and reads as ?", changeInWords(limitChange(unknown), true), "? → 6");
eq("…and counts as a change", limitChange(unknown).changed, true);

eq("no campaign limit in week 2 means no limit change", limitChange(switchChanges(rows1, week({ warmupEmails: "20" }))), null);
eq("0 is a real limit", changeInWords(limitChange(switchChanges(rows1, week({ campaignEmails: "0" }))), true), "3 → 0");

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
