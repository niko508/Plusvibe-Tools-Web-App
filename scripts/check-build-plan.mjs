// Unit checks for Create All Campaign Types' build: role split, the 1,000
// ESP split, and the names. Imports the REAL module.
//
//   node scripts/check-build-plan.mjs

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

const B = await importTs("@/lib/campaign-types/build-plan");
const { planBuild, roleOf, roleFieldOf, baseName, buildName, poolsOf } = B;
const BASE = "Manufacturing - metals - AI SEO/GEO (December)";
const leads = (n, role, google = n) =>
  Array.from({ length: n }, (_, i) => ({ lead: `${role}${i}`, role, esp: i < google ? "GOOGLE" : "MICROSOFT" }));
const shape = (p) => p.campaigns.map((c) => [c.name, c.leads.length]);

console.log("--- roles");
eq("MARKETING is Marketing", roleOf("MARKETING"), "M");
eq("…in any case", roleOf(" marketing "), "M");
eq("OWNER is Owner", roleOf("OWNER"), "O");
eq("empty is Owner", roleOf(""), "O");
eq("anything else is Owner", roleOf("SALES"), "O");
eq("read from the lead", roleFieldOf({ job_title_category: "MARKETING" }), "MARKETING");
eq("…or its custom variables", roleFieldOf({ custom_variables: { Job_Title_Category: "OWNER" } }), "OWNER");
eq("…missing is empty", roleFieldOf({ email: "a@b.c" }), "");

console.log("--- names");
eq("Owner, Google", buildName(BASE, "google", "O"), `🟡 (O) - NOT EDITED - ${BASE}`);
eq("Marketing, mixed", buildName(BASE, "mixed", "M"), `🟡🔵 (M) - NOT EDITED - ${BASE}`);
eq("no role split", buildName(BASE, "microsoft", null), `🔵 - NOT EDITED - ${BASE}`);
eq("base from a plain original", baseName(`🟡 ${BASE}`), BASE);
eq("base from an earlier build", baseName(`🟡🔵 (M) - NOT EDITED - ${BASE}`), BASE);
eq("base from a hand-named (O) one", baseName(`🟡 (O) ${BASE}`), BASE);
eq("base keeps inner dashes", baseName("Landscaping - tree service (May)"), "Landscaping - tree service (May)");
eq("pools: mixed sends from both", poolsOf("mixed"), ["google", "microsoft"]);

console.log("--- the role minimum");
eq("170 = 120 Owner + 50 Marketing: one Owner campaign", shape(planBuild([...leads(120, "O"), ...leads(50, "M")], { roleSplit: true, base: BASE })),
  [[`🟡🔵 (O) - NOT EDITED - ${BASE}`, 170]]);
eq("…and says Marketing joined Owner", planBuild([...leads(120, "O"), ...leads(50, "M")], { roleSplit: true, base: BASE }).counts.merged, { from: "M", into: "O", leads: 50 });
eq("350 = 200 Owner + 150 Marketing: both", shape(planBuild([...leads(200, "O"), ...leads(150, "M")], { roleSplit: true, base: BASE })),
  [[`🟡🔵 (O) - NOT EDITED - ${BASE}`, 200], [`🟡🔵 (M) - NOT EDITED - ${BASE}`, 150]]);
eq("exactly 100 Marketing is enough", planBuild([...leads(300, "O"), ...leads(100, "M")], { roleSplit: true, base: BASE }).campaigns.length, 2);
eq("Owner short, Marketing not: Owner joins Marketing", shape(planBuild([...leads(60, "O"), ...leads(400, "M")], { roleSplit: true, base: BASE })),
  [[`🟡🔵 (M) - NOT EDITED - ${BASE}`, 460]]);
eq("both short: one Owner campaign with all", shape(planBuild([...leads(60, "O"), ...leads(40, "M")], { roleSplit: true, base: BASE })),
  [[`🟡🔵 (O) - NOT EDITED - ${BASE}`, 100]]);
eq("no role split: no (O)/(M), roles ignored", shape(planBuild([...leads(60, "O"), ...leads(400, "M")], { roleSplit: false, base: BASE })),
  [[`🟡🔵 - NOT EDITED - ${BASE}`, 460]]);

console.log("--- the Google / Microsoft split");
eq("1,000+ splits into 🟡 and 🔵, biggest first", shape(planBuild(leads(1500, "O", 600), { roleSplit: true, base: BASE })),
  [[`🔵 (O) - NOT EDITED - ${BASE}`, 900], [`🟡 (O) - NOT EDITED - ${BASE}`, 600]]);
eq("999 stays together", shape(planBuild(leads(999, "O", 500), { roleSplit: true, base: BASE })), [[`🟡🔵 (O) - NOT EDITED - ${BASE}`, 999]]);
eq("a side with no leads is not made", shape(planBuild(leads(1200, "O", 1200), { roleSplit: true, base: BASE })), [[`🟡 (O) - NOT EDITED - ${BASE}`, 1200]]);
eq("split per role: big Owner splits, small Marketing stays mixed",
  shape(planBuild([...leads(2000, "O", 1200), ...leads(300, "M", 100)], { roleSplit: true, base: BASE })),
  [[`🟡 (O) - NOT EDITED - ${BASE}`, 1200], [`🔵 (O) - NOT EDITED - ${BASE}`, 800], [`🟡🔵 (M) - NOT EDITED - ${BASE}`, 300]]);
eq("other-ESP leads go 🔵", planBuild([{ lead: "x", role: "O", esp: "OTHER" }, ...leads(1000, "O")], { roleSplit: true, base: BASE }).campaigns.find((c) => c.pool === "microsoft").leads, ["x"]);
eq("every lead goes somewhere exactly once", (() => { const p = planBuild([...leads(2000, "O", 1200), ...leads(300, "M", 100)], { roleSplit: true, base: BASE }); return p.campaigns.reduce((n, c) => n + c.leads.length, 0); })(), 2300);
eq("no leads, no campaigns", planBuild([], { roleSplit: true, base: BASE }).campaigns, []);

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
