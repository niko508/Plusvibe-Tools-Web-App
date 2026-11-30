// Unit checks for Volume Targets: what is read from the form and the file, the
// lead mix a client is planned on, and the inboxes it is short of or has
// spare. Imports the REAL module.
//
//   node scripts/check-volume-targets.mjs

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

const {
  parseTarget, parseSharePercent, normalizeClient, normalizeTargets, measuredShare, effectiveShare,
  mixWindow, needOf, needInWords, deltaInWords, shareInWords, MIX_WINDOW_DAYS,
} = await importTs("@/lib/volume-targets/targets");

const RATES = { google: 15, azure50: 3, azure25: 5 };
const mix = (google, microsoft, other = 0) => ({ google, microsoft, other, from: "2026-06-01", to: "2026-11-28", at: 1 });

// --- the form ------------------------------------------------------------------
console.log("--- the form");
eq("a target is a whole number", parseTarget("5000"), { value: 5000, problem: null });
eq("…thousands separators are fine", parseTarget("5,000").value, 5000);
eq("…blank clears it", parseTarget("  "), { value: null, problem: null });
eq("…and a fraction or a word is refused", [parseTarget("12.5").problem !== null, parseTarget("lots").problem !== null], [true, true]);
eq("the Google share is typed as a percentage", parseSharePercent("30"), { value: 0.3, problem: null });
eq("…with or without the sign", parseSharePercent("62.5%").value, 0.625);
eq("…blank falls back to the measured one", parseSharePercent(""), { value: null, problem: null });
eq("…and over 100 is refused", parseSharePercent("140").problem !== null, true);

// --- the file ------------------------------------------------------------------
console.log("--- the file");
eq("an unreadable client is simply not set", normalizeClient("nonsense"), { target: null, googleShare: null, measured: null });
eq("a stored client reads back", normalizeClient({ target: 4000, googleShare: 0.4, measured: mix(600, 400) }),
  { target: 4000, googleShare: 0.4, measured: mix(600, 400) });
eq("a share outside 0–1 is dropped, the target kept", normalizeClient({ target: 4000, googleShare: 40 }).googleShare, null);
eq("targets are kept per workspace id", Object.keys(normalizeTargets({ a: { target: 1 }, b: {} })), ["a", "b"]);

// --- the lead mix --------------------------------------------------------------
console.log("--- the lead mix");
// TA Monroe, Jun–Nov 2026: new leads contacted by recipient provider.
eq("the share is Google out of everything", Math.round(measuredShare(mix(45721, 27550, 2456)) * 100), 60);
eq("nothing contacted is no share", measuredShare(mix(0, 0)), null);
eq("the measured share is used", effectiveShare({ target: 1, googleShare: null, measured: mix(600, 400) }), { share: 0.6, source: "measured" });
eq("…a typed one wins", effectiveShare({ target: 1, googleShare: 0.25, measured: mix(600, 400) }), { share: 0.25, source: "typed" });
eq("…few leads is used but called thin", effectiveShare({ target: 1, googleShare: null, measured: mix(60, 40) }).source, "thin");
eq("…and none at all is none", effectiveShare({ target: 1, googleShare: null, measured: null }), { share: null, source: "none" });
eq("the window is the last 180 days, ending yesterday", mixWindow(new Date("2026-11-30T09:00:00Z")), { from: "2026-06-03", to: "2026-11-29" });
eq("…as many days as it says", MIX_WINDOW_DAYS, 180);

// --- what a client needs -------------------------------------------------------
console.log("--- what a client needs");
const client = (target, share) => ({ target, googleShare: share, measured: null });
// The worked example: 5,000 a day, 30% Google, holding 131 Google and 535 Azure 25.
const n = needOf(client(5000, 0.3), { google: 131, azure50: 0, azure25: 535 }, RATES);
eq("capacity is what the inboxes carry", [n.capacity, n.delta], [131 * 15 + 535 * 5, 131 * 15 + 535 * 5 - 5000]);
eq("the target splits by the lead mix", [n.google.target, n.azure.target], [1500, 3500]);
eq("ideal inboxes are the target over the rate", [n.google.ideal, n.azure.ideal], [100, 700]);
eq("31 Google inboxes spare, 165 Azure to add", [n.google.need, n.azure.need], [-31, 165]);
eq("a part of an inbox to add is a whole one", needOf(client(1000, 1), { google: 66, azure50: 0, azure25: 0 }, RATES).google.need, 1);
eq("…and a part of a spare one is not spare", needOf(client(1000, 1), { google: 67, azure50: 0, azure25: 0 }, RATES).google.need, 0);
// Azure 50s carry 3 a day; what is missing is bought as Azure 25s.
const a50 = needOf(client(1000, 0), { google: 0, azure50: 100, azure25: 100 }, RATES);
eq("Azure 50s count at their own rate", a50.azure.capacity, 800);
eq("…and the shortfall is in Azure 25s", a50.azure.need, 40);
eq("no target, nothing to say", needOf(client(null, 0.5), { google: 1, azure50: 0, azure25: 1 }, RATES), null);
const noMix = needOf(client(2000, null), { google: 100, azure50: 0, azure25: 100 }, RATES);
eq("no lead mix: the total still reads, the split does not", [noMix.delta, noMix.google, noMix.azure], [0, null, null]);

// --- in words ------------------------------------------------------------------
console.log("--- in words");
eq("inboxes to add, spare, or neither", [needInWords(165), needInWords(-31), needInWords(0)], ["+165", "31 spare", "on target"]);
eq("capacity short, over, or on it", [deltaInWords(-1250), deltaInWords(310), deltaInWords(0)], ["−1,250", "+310", "on target"]);
eq("the mix in words", shareInWords(0.62), "62% Google · 38% Microsoft & other");

console.log(failures === 0 ? "\nAll volume target checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
