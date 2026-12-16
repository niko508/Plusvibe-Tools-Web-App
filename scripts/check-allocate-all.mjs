// Unit checks for Start Outreach's "allocate all": how a batch of ready
// domains is shared between the clients that are short. Imports the REAL
// module.
//
//   node scripts/check-allocate-all.mjs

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

const { allocate, describeSide, sideOf, wholeDomains } = await importTs("@/lib/start-outreach/allocate-all");

const RATES = { google: 15, azure50: 3, azure25: 5 };
/** n Azure 25 domains of 25 inboxes (125 emails a day each), oldest first. */
const azure = (n, prefix = "az") => Array.from({ length: n }, (_, i) => ({ domain: `${prefix}${String(i).padStart(2, "0")}.com`, category: "azure25", ready: 25, total: 25, days: 30 - i * 0.01 }));
/** n Google domains of 3 inboxes (45 emails a day each). */
const google = (n) => Array.from({ length: n }, (_, i) => ({ domain: `g${String(i).padStart(3, "0")}.com`, category: "google", ready: 3, total: 3, days: 20 }));
const client = (name, googleShort, azureShort) => ({ workspaceId: name.toLowerCase(), name, google: googleShort, azure: azureShort });
const given = (a) => Object.fromEntries(a.clients.map((c) => [c.name, [c.google.inboxes, c.azure.inboxes]]));

// --- the sides -----------------------------------------------------------------
console.log("--- the sides");
eq("Google is its own side; both Azures are the other", ["google", "azure25", "azure50"].map(sideOf), ["google", "azure", "azure"]);

// --- enough to go round ----------------------------------------------------------
console.log("--- enough to go round");
// 10 Azure domains = 1,250 a day. Unicorn lacks 500, Kovah 250: both are covered.
let a = allocate(azure(10), [client("Unicorn", 0, 500), client("Kovah", 0, 250)], RATES);
eq("each gets what it lacks, in whole domains", given(a), { Unicorn: [0, 100], Kovah: [0, 50] });
eq("…and the rest stays behind", [a.azure.leftoverDomains.length, a.azure.leftoverInboxes, a.azure.fraction], [4, 100, 1]);
eq("the oldest domains go out first", a.clients.flatMap((c) => c.domains).sort().slice(0, 6), ["az00.com", "az01.com", "az02.com", "az03.com", "az04.com", "az05.com"]);

// --- not enough: the same fraction each -------------------------------------------
console.log("--- not enough");
// 8 domains = 1,000 a day against 2,000 lacked: half each, not biggest first.
a = allocate(azure(8), [client("Unicorn", 0, 1000), client("Kovah", 0, 500), client("Media", 0, 500)], RATES);
eq("every short client gets the same share of its gap", given(a), { Unicorn: [0, 100], Kovah: [0, 50], Media: [0, 50] });
eq("…and nothing is left", [a.azure.fraction, a.azure.leftoverInboxes], [0.5, 0]);

// --- the sides never cover for each other -----------------------------------------
console.log("--- Google for Google, Azure for Azure");
a = allocate([...google(10), ...azure(4)], [client("Limn", 300, 0), client("Monroe", 0, 250)], RATES);
eq("Google domains to the client short of Google, Azure to Azure", given(a), { Limn: [21, 0], Monroe: [0, 50] });
eq("a client short of Google alone is given no Azure", a.clients.find((c) => c.name === "Limn").azure.domains, []);
eq("with nobody short on a side, its domains stay", allocate(azure(3), [client("Limn", 300, 0)], RATES).azure.leftoverDomains.length, 3);

// --- to the nearest domain ---------------------------------------------------------
console.log("--- to the nearest domain");
eq("owed 70 a day: a 125 domain is nearer than none", given(allocate(azure(2), [client("A", 0, 70)], RATES)), { A: [0, 25] });
eq("owed 50 a day: none is nearer", allocate(azure(2), [client("A", 0, 50)], RATES).clients, []);
// An Azure 50 carries 3 a day an inbox: 50 of them are 150 a day, not 250.
a = allocate([{ domain: "big.com", category: "azure50", ready: 50, total: 50, days: 40 }], [client("A", 0, 150)], RATES);
eq("an Azure 50 is worth what it carries", [a.clients[0].azure.emails, a.clients[0].azure.inboxes], [150, 50]);

// --- leaving a client out ----------------------------------------------------------
console.log("--- leaving a client out");
const three = [client("Unicorn", 0, 1000), client("Kovah", 0, 500), client("Media", 0, 500)];
a = allocate(azure(8), three.filter((c) => c.name !== "Unicorn"), RATES);
eq("the rest are re-shared without it", given(a), { Kovah: [0, 100], Media: [0, 100] });

// --- only whole domains ---------------------------------------------------------------
console.log("--- only whole domains");
const w = wholeDomains([
  { domain: "all.com", category: "azure25", ready: 25, total: 25, days: 30 },
  { domain: "some.com", category: "azure25", ready: 20, total: 25, days: 30 },
  { domain: "none.com", category: "azure25", ready: 0, total: 25, days: 30 },
]);
eq("a domain with every mailbox ready is shared out", w.whole.map((d) => d.domain), ["all.com"]);
eq("…one with some still warming waits", w.partial.map((d) => d.domain), ["some.com"]);

// --- the same numbers, the same split ----------------------------------------------
console.log("--- repeatable");
const mixed = [...azure(7), ...google(30)];
eq("two runs agree", JSON.stringify(allocate(mixed, three, RATES)), JSON.stringify(allocate([...mixed].reverse(), [...three].reverse(), RATES)));
eq("nothing is given twice", (() => { const all = allocate(mixed, [client("A", 400, 400), client("B", 400, 400)], RATES).clients.flatMap((c) => c.domains); return all.length === new Set(all).size; })(), true);

// --- in words ----------------------------------------------------------------------
console.log("--- in words");
a = allocate(azure(8), three, RATES);
eq("short of enough", describeSide("azure", a.azure), "Azure: 1,000 emails a day ready, 2,000 lacked — each client gets about 50% of what it is short of.");
eq("nothing ready", describeSide("google", a.google), "Google: nothing ready.");
eq("enough, with some over", describeSide("azure", allocate(azure(10), [client("U", 0, 500)], RATES).azure),
  "Azure: 1,250 emails a day ready, 500 lacked — every shortfall is covered, 150 inboxes left over.");

console.log(failures === 0 ? "\nAll allocate-all checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
