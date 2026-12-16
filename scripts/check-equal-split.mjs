// Unit checks for Start Outreach's "split equally": a set number of ready
// inboxes shared evenly between chosen clients, whole domains only. Imports
// the REAL module.
//
//   node scripts/check-equal-split.mjs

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

const { splitEqually, describeEqualSplit } = await importTs("@/lib/start-outreach/equal-split");

/** n domains of `size` inboxes, oldest first. */
const doms = (n, size = 25, prefix = "d") =>
  Array.from({ length: n }, (_, i) => ({ domain: `${prefix}${String(i).padStart(2, "0")}.com`, ready: size, days: 40 - i }));
const C = (...names) => names.map((n) => ({ workspaceId: n.toLowerCase(), name: n }));
const counts = (s) => Object.fromEntries(s.clients.map((c) => [c.name, c.inboxes]));

console.log("--- equal shares");
{
  const s = splitEqually(doms(12), C("Ohana", "AI", "Momentum"), 300);
  eq("300 in 25s between three is 100 each", counts(s), { Ohana: 100, AI: 100, Momentum: 100 });
  eq("…on 12 domains", s.domains, 12);
  eq("…exactly", s.shortfall, null);
  eq("every domain goes to one client only",
    new Set(s.clients.flatMap((c) => c.domains)).size, s.clients.reduce((n, c) => n + c.domains.length, 0));
}
{
  const s = splitEqually(doms(12), C("Ohana", "AI", "Momentum"), 200);
  eq("200 between three is as equal as whole domains allow", counts(s), { Ohana: 75, AI: 75, Momentum: 50 });
  eq("…exactly 200", [s.inboxes, s.shortfall], [200, null]);
}
{
  const s = splitEqually(doms(12), C("A", "B"), 110);
  eq("never past the number asked for: 110 in 25s is 100", [s.inboxes, s.shortfall], [100, "rounded-down"]);
  eq("…shared 50 / 50", counts(s), { A: 50, B: 50 });
}
{
  const s = splitEqually(doms(4), C("A", "B"), 500);
  eq("more than is on offer takes everything", [s.inboxes, s.available, s.shortfall], [100, 100, "short"]);
}

console.log("--- which domains");
{
  const s = splitEqually(doms(6), C("A", "B"), 50);
  eq("the longest-warmed go first", s.clients.flatMap((c) => c.domains).sort(), ["d00.com", "d01.com"]);
}
{
  const mixed = [
    { domain: "big.com", ready: 25, days: 30 },
    { domain: "mid.com", ready: 12, days: 29 },
    { domain: "small.com", ready: 8, days: 28 },
    { domain: "tiny.com", ready: 5, days: 27 },
  ];
  const s = splitEqually(mixed, C("A", "B"), 30);
  eq("a domain that would overshoot is skipped, a smaller one tried", s.clients.flatMap((c) => c.domains), ["big.com", "tiny.com"]);
  eq("…landing on 30", s.inboxes, 30);
}
eq("domains with nothing ready are not offered",
  splitEqually([{ domain: "x.com", ready: 0, days: 50 }, ...doms(1)], C("A"), 25).clients[0].domains, ["d00.com"]);
eq("the same client chosen twice is one client",
  splitEqually(doms(4), [...C("A"), ...C("A"), ...C("B")], 100).clients.map((c) => c.name), ["A", "B"]);
eq("no clients, nothing given", splitEqually(doms(4), [], 100).inboxes, 0);
eq("nothing asked, nothing given", splitEqually(doms(4), C("A"), 0).inboxes, 0);
eq("a client may get nothing when there is too little", counts(splitEqually(doms(1), C("A", "B"), 25)), { A: 25, B: 0 });

console.log("--- in words");
eq("exact", describeEqualSplit(splitEqually(doms(12), C("A", "B", "C"), 300), "Microsoft"), "300 inboxes on 12 domains — exactly 300.");
eq("rounded down", describeEqualSplit(splitEqually(doms(12), C("A", "B"), 110), "Microsoft"),
  "100 inboxes on 4 domains — 110 is not a whole number of domains, so it rounds down.");
eq("short", describeEqualSplit(splitEqually(doms(4), C("A"), 150), "Google"),
  "100 inboxes on 4 domains — every Google inbox on offer, 50 short of 150.");
eq("no clients", describeEqualSplit(splitEqually(doms(4), [], 100), "Google"), "Tick the clients to share between.");

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
