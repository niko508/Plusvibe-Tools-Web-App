import "server-only";

import { promises as fs } from "fs";
import path from "path";
import { EMPTY_CLIENT, normalizeTargets, type ClientTarget, type MeasuredMix, type VolumeTargets } from "./targets";

// Where the volume targets live: one file on the volume beside the other
// tools' records, written whole through a temp file so a crash mid-write
// leaves the old file rather than half the new one.
//
// On the server rather than in a browser because two other pages plan on
// them — Sending Capacity and Start Outreach's allocation — and a target set
// on one machine has to be the target everywhere.

const JOBS_BASE = process.env.JOBS_DIR || path.join(process.cwd(), ".jobs-data");
const DIR = path.join(JOBS_BASE, "volume-targets");
const FILE = path.join(DIR, "targets.json");

export async function loadTargets(): Promise<VolumeTargets> {
  try {
    return normalizeTargets(JSON.parse(await fs.readFile(FILE, "utf8")));
  } catch {
    return {};
  }
}

// One writer at a time: a measured mix arriving while the form saves must not
// put back the targets from before the save.
let chain: Promise<unknown> = Promise.resolve();

function update(change: (current: VolumeTargets) => VolumeTargets): Promise<VolumeTargets> {
  const next = chain.then(async () => {
    const merged = normalizeTargets(change(await loadTargets()));
    await fs.mkdir(DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(merged), "utf8");
    await fs.rename(tmp, FILE);
    return merged;
  });
  chain = next.catch(() => {});
  return next;
}

/**
 * Saves what the form holds — the target and the typed share, per client.
 * What was measured is never taken from the form: it is kept as it stands.
 */
export function saveTyped(typed: Record<string, Pick<ClientTarget, "target" | "googleShare">>): Promise<VolumeTargets> {
  return update((current) => {
    const out: VolumeTargets = { ...current };
    for (const [id, t] of Object.entries(typed)) {
      out[id] = { ...(current[id] ?? EMPTY_CLIENT), target: t.target, googleShare: t.googleShare };
    }
    return out;
  });
}

export function saveMeasured(workspaceId: string, measured: MeasuredMix): Promise<VolumeTargets> {
  return update((current) => ({
    ...current,
    [workspaceId]: { ...(current[workspaceId] ?? EMPTY_CLIENT), measured },
  }));
}
