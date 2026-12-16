// Unit checks for watching a listed domain: the windows, the standing
// against the workspace, and what each look says. Imports the REAL module.
//
//   node scripts/check-blocked-watch.mjs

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

const W = await importTs("@/lib/blocked-inboxes/watch");
const f = (contacted, replies, ooo = 0) => ({ sent: contacted, contacted, replies, ooo });
const side = (domain, workspace) => ({ start: "", end: "", domain, workspace });

console.log("--- the windows");
eq("30 days before the listing, and from the day after it", W.windows("2026-11-10", "2026-12-08"),
  { before: { start: "2026-10-11", end: "2026-11-09" }, after: { start: "2026-11-11", end: "2026-12-08" } });
eq("days are counted whole", [W.daysSince(0, 86_400_000 * 14 - 1), W.daysSince(0, 86_400_000 * 14)], [13, 14]);
eq("daily rows are summed inside the window, both ends in",
  W.sumDays([{ date: "2026-11-09", ...f(10, 1) }, { date: "2026-11-10", ...f(10, 1) }, { date: "2026-11-11", ...f(10, 1, 1) }], "2026-11-10", "2026-11-11"),
  { sent: 20, contacted: 20, replies: 2, ooo: 1 });

console.log("--- standing against the workspace");
const before = side(f(1000, 5, 15), f(10000, 50, 150)); // 2% vs 2% → 100
eq("the domain's rate as a share of its workspace's", W.standing(before), 100);
eq("no workspace rate, no standing", W.standing(side(f(1000, 5), f(0, 0))), null);
const halved = side(f(1000, 2, 6), f(10000, 50, 150)); // 0.8% vs 2% → 40
eq("a domain that fell while its workspace held", W.compare(before, halved), { standingBefore: 100, standingAfter: 40, change: 40 });
const bothFell = side(f(1000, 2, 8), f(10000, 25, 75)); // 1% vs 1% → 100
eq("a domain that fell WITH its workspace has not changed", W.compare(before, bothFell).change, 100);

console.log("--- what a look says");
const j = (day, after, o = {}) => W.judgeWatch({ day, googleHosted: false, before, after, ...o });
eq("before day 14: nothing", j(13, halved), null);
eq("day 14: a fall to 40% is not yet called", j(14, halved), null);
eq("day 14: a collapse is", j(14, side(f(1000, 0, 2), f(10000, 50, 150))), "affected");
eq("day 28: under half is affected", j(28, halved), "affected");
eq("day 28: exactly half is not", j(28, side(f(1000, 3, 7), f(10000, 50, 150))), "not-affected");
eq("day 28: unchanged is not affected", j(28, bothFell), "not-affected");
eq("too few leads contacted since: too little to tell at day 28, still watching before", [j(28, side(f(200, 0, 0), f(10000, 50, 150))), j(20, side(f(200, 0, 0), f(10000, 50, 150)))], ["too-little", null]);
eq("too few before the listing: too little", W.judgeWatch({ day: 28, googleHosted: false, before: side(f(100, 1, 1), f(10000, 50, 150)), after: halved }), "too-little");
eq("Google-hosted is never judged", [j(14, side(f(1000, 0, 0), f(10000, 50, 150)), { googleHosted: true }), j(28, halved, { googleHosted: true })], [null, "not-judged"]);

console.log("--- pooled");
const p = W.pool([{ before, after: halved }, { before, after: bothFell }]);
eq("every domain's figures and every workspace's, summed", [p.n, W.rateOoo(p.before.domain), W.rateOoo(p.after.domain), W.rateOoo(p.after.workspace)], [2, 2, 0.9, 1.5]);
eq("…and compared as one", p.comparison, { standingBefore: 100, standingAfter: 60, change: 60 });

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
