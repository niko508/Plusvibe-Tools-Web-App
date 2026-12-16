// Shared types for Create All Campaign Types jobs (server + client).
//
// A run takes SEVERAL original campaigns from one workspace and, for each,
// produces up to six:
//
//   🟡 Tree Removal (August)                source, untouched copy-wise
//   🔵 Tree Removal (August)                Microsoft leads           (Default)
//   🟡 Tree Removal - Opt Out (August)      opt-out line on step 1    (With Opt Out)
//   🔵 Tree Removal - Opt Out (August)      both
//   🟡 Tree Removal - Signature (August)    step 1 signs off with the signature (With Signature)
//   🔵 Tree Removal - Signature (August)    both
//
// Three phases:
//   1 segmenting  every original's leads are sorted by their Segment field
//                 into the original that segment names
//   2 building    each original in turn: sort its leads by mailbox provider,
//                 duplicate the copies asked for, move the leads into them,
//                 launch everything
//   3 tagging     every plain campaign is tagged google-pool, every 🔵 one
//                 microsoft-pool

import type { SegmentRule } from "@/lib/campaign-types/segments";

export const MAX_STORED_ERRORS = 50;

/**
 * The campaign types a run can build. Defined here rather than in
 * campaign-types/kinds.ts, which imports CREATED_ROLES from this file: the
 * dependency has to run one way.
 */
export type CampaignKind = "default" | "optOut" | "signature" | "optOutOnly";

/**
 * What a run does.
 *
 * "create" is the whole thing. "move" finds the copies by name instead of
 * making them — they were built by an earlier run — and launches nothing;
 * the segment sort, the provider split and the pool tags happen either way.
 */
/**
 * "fix" puts leads where they should have gone: it reads the campaigns it is
 * given, takes the ones carrying a segment, and moves them into campaigns
 * picked by hand. It builds nothing and launches nothing.
 */
/**
 * "build" is Create All Campaign Types as it runs now: after the segment sort
 * each original is split by Owner / Marketing (optionally) and by Google /
 * Microsoft, and every campaign that comes out is made in Plusvibe as a
 * NOT EDITED draft holding its leads — no Opt Out or Signature copies, and
 * nothing launched. See campaign-types/build-plan.ts.
 */
export type CampaignTypesMode = "create" | "move" | "fix" | "build";

export type CampaignTypesStatus =
  /** Accepted and waiting its turn — nothing has been created for it yet. */
  | "queued"
  | "running"
  | "done"
  | "aborted"
  | "interrupted"
  | "error";

/** The three phases the card shows as steps. */
export type JobPhase = "segmenting" | "building" | "tagging" | "finished";

export const JOB_PHASE_ORDER: Exclude<JobPhase, "finished">[] = ["segmenting", "building", "tagging"];

export function jobPhaseLabel(phase: Exclude<JobPhase, "finished">, mode: CampaignTypesMode | undefined): string {
  if (phase === "segmenting") return "Sorting by segment";
  if (phase === "tagging") return "Tagging the pools";
  return mode === "move" ? "Moving leads" : "Building campaigns";
}

/** The four steps each original goes through inside the building phase. */
export type CampaignTypesPhase = "sorting" | "duplicating" | "moving" | "activating" | "finished";

export const PHASE_ORDER: Exclude<CampaignTypesPhase, "finished">[] = ["sorting", "duplicating", "moving", "activating"];

export const PHASE_LABELS: Record<CampaignTypesPhase, string> = {
  sorting: "Sorting leads",
  duplicating: "Duplicating campaigns",
  moving: "Moving leads",
  activating: "Activating campaigns",
  finished: "Finished",
};

/** A move run finds its campaigns rather than making them. */
export const MOVE_PHASE_LABELS: Record<CampaignTypesPhase, string> = {
  ...PHASE_LABELS,
  duplicating: "Finding campaigns",
};

export function phaseLabel(phase: CampaignTypesPhase, mode: CampaignTypesMode | undefined): string {
  return (mode === "move" ? MOVE_PHASE_LABELS : PHASE_LABELS)[phase];
}

export type PhaseState = "pending" | "running" | "done" | "skipped" | "error";

/** The six campaigns, by role. */
export type CampaignRole = "source" | "blue" | "optOut" | "blueOptOut" | "signature" | "blueSignature";

/** The five roles this tool can create. */
export type CreatedRole = Exclude<CampaignRole, "source">;

/**
 * Creation order. "blue" leads because the two 🔵 copies duplicate from it
 * rather than from the source, so it has to exist first.
 */
export const CREATED_ROLES: CreatedRole[] = ["blue", "optOut", "blueOptOut", "signature", "blueSignature"];

/** Roles whose step 1 gets the opt-out spintax appended. */
export const OPT_OUT_ROLES: CreatedRole[] = ["optOut", "blueOptOut"];

/** Roles whose step 1 signs off with {{sender_signature}}. */
export const SIGNATURE_ROLES: CreatedRole[] = ["signature", "blueSignature"];

/** The 🔵 copies, duplicated from the blue campaign when there is one. */
export const FROM_BLUE_ROLES: CreatedRole[] = ["blueOptOut", "blueSignature"];

export type RoleNames = Record<CreatedRole, string>;

export interface CreatedCampaign {
  role: CreatedRole;
  /** The name it is (or will be) created under. */
  name: string;
  /** Set once the campaign exists. */
  campaignId?: string;
  /**
   * True when a campaign with this name already existed and was adopted
   * instead of duplicated — what makes a resumed run safe to repeat.
   */
  reused?: boolean;
  state: PhaseState;
  error?: string;
  /** Opt-out copy, for the two Opt Out roles only. */
  optOut?: {
    state: PhaseState;
    /** Variation labels that got the block on this run. */
    applied: string[];
    /** Of those, the ones whose previous opt-out text was swapped for the current one. */
    replaced?: string[];
    /** Labels that already had it. */
    alreadyPresent: string[];
    error?: string;
  };
  /** Sign-off swap, for the two Signature roles only. */
  signature?: {
    state: PhaseState;
    /** Variation labels swapped to {{sender_signature}} on this run. */
    applied: string[];
    /** Labels already signing off with it. */
    alreadyPresent: string[];
    /** Labels carrying neither variable, so nothing was swapped. */
    missing: string[];
    error?: string;
  };
}

export interface SortingProgress {
  leadsFound: number;
  microsoft: number;
  /** Google recipients. Absent on the oldest records, where `other` was everything not Microsoft. */
  google?: number;
  /** Neither Microsoft nor Google; they go to the 🔵 campaigns. */
  other: number;
  domainsTotal: number;
  domainsResolved: number;
  /** Domains whose MX lookup failed; classified as neither. */
  unresolvedDomains: number;
  /** Leads classified from a field on the lead rather than DNS. */
  fromLeadField: number;
  /** True if lead collection stopped before the campaign was exhausted. */
  hitPageLimit?: boolean;
}

export interface MoveTarget {
  role: CreatedRole;
  name: string;
  planned: number;
  moved: number;
  /** Planned for this campaign but left in the source: refused, or unconfirmed. */
  unmoved?: number;
  /** Moved here by the interrupted run(s) this one continues. Not in `planned`. */
  carried?: number;
  state: PhaseState;
}

export interface MovingProgress {
  targets: MoveTarget[];
  /** Leads left in the source campaign by design. */
  staysInSource: number;
  processed: number;
  plannedTotal: number;
  /** Leads that stayed in the source when they should have moved. */
  unmoved?: number;
  /** Why, by reason, e.g. { duplicate: 2, "invalid-email": 1 }. */
  unmovedReasons?: Record<string, number>;
  /** Plusvibe's lead quota was reached mid-split; the rest was skipped. */
  quotaHit?: boolean;
}

export interface ActivationTarget {
  role: CampaignRole;
  name: string;
  state: PhaseState;
  error?: string;
}

/** One original campaign and everything built from it. */
export interface SourceRun {
  campaignId: string;
  campaignName: string;
  state: PhaseState;
  phase: CampaignTypesPhase;
  phaseStates: Record<Exclude<CampaignTypesPhase, "finished">, PhaseState>;
  sorting: SortingProgress;
  created: CreatedCampaign[];
  moving: MovingProgress;
  activation: ActivationTarget[];
  /** Move leads only: see SourceInput.arrivalsOnly. */
  arrivalsOnly?: boolean;
  /**
   * The leads the segment step moved into an arrivals-only original, by email
   * (lower-case). Only these are split; the rest of its leads stay put.
   */
  arrivals?: string[];
  /**
   * Opt Out only: the original itself is turned into the Opt Out campaign —
   * the opt-out line added to its step 1, then renamed — before its 🔵 copy
   * is made from it.
   */
  convert?: ConvertOriginal;
}

export interface ConvertOriginal {
  state: PhaseState;
  /** The name it had, and the Opt Out name it gets. */
  from: string;
  to: string;
  /** Step-1 variants that got the line, of those the ones whose old text was swapped, and the ones that had it. */
  applied: string[];
  replaced: string[];
  alreadyPresent: string[];
  renamed: boolean;
  error?: string;
}

export interface SegmentRuleProgress {
  segment: string | null;
  campaignId: string;
  campaignName: string;
  planned: number;
  moved: number;
  unmoved?: number;
  state: PhaseState;
}

export interface SegmentingProgress {
  rules: SegmentRuleProgress[];
  leadsFound: number;
  /** Already in the campaign their segment names. */
  stayed: number;
  /** A segment no rule covers; left where they were. */
  unmapped: number;
  unmappedSegments: string[];
  plannedTotal: number;
  processed: number;
  moved: number;
  unmoved?: number;
  unmovedReasons?: Record<string, number>;
}

export interface TagTarget {
  campaignId: string;
  name: string;
  /** "google-pool" or "microsoft-pool". */
  tag: string;
  /** The other pool's tag, found on the campaign and taken off. */
  removed?: string;
  state: PhaseState;
  error?: string;
}

export interface TaggingProgress {
  targets: TagTarget[];
  /** Pool tags this run had to create in the workspace. */
  tagsCreated: string[];
}

export interface CampaignTypesJob {
  id: string;
  label: string;
  /** Absent on records written before Move Leads existed, i.e. "create". */
  mode?: CampaignTypesMode;
  status: CampaignTypesStatus;
  phase: JobPhase;
  phaseStates: Record<Exclude<JobPhase, "finished">, PhaseState>;
  createdAt: number;
  updatedAt: number;
  /** When the job left the queue and actually began. Unset while queued. */
  startedAt?: number;
  /**
   * 1 = next to run. Set only while queued, and computed per request rather
   * than stored — it changes as the jobs ahead finish.
   */
  queuePosition?: number;

  workspaceId?: string;
  workspaceName: string;

  /** The campaign types this run builds. */
  kinds: CampaignKind[];

  segmenting: SegmentingProgress;
  sources: SourceRun[];
  /** A "fix" run's own progress. Absent on create and move runs. */
  allocation?: AllocationProgress;
  /** A "build" run's own progress. Absent on every other run. */
  build?: BuildProgress;
  /** Every campaign in the workspace launched at the end (Add More Leads, and the workspace flow). */
  workspaceActivation?: AllocActivation[];
  /** The workspace flow: the running campaigns paused before anything else. */
  workspacePause?: WorkspacePause;
  /** The workspace flow: the ESP app's Manual Run for this workspace, once the leads are in place. */
  espRun?: EspRunProgress;
  tagging: TaggingProgress;

  errors: string[];
  errorsTruncated?: boolean;

  /**
   * What the run was started with — everything bar the API key — so it can
   * be started again after a restart. Absent on records from before.
   */
  request?: CampaignTypesStartPayload;
  /** When a restart cut the run off. */
  interruptedAt?: number;
  /**
   * When a restart cut the run off and it was picked up again in place — the
   * same card carrying on, not a new run. Leads already moved are counted.
   */
  resumes?: number[];
  /** Older records: the run that picked this one up after it was interrupted. */
  resumedAs?: string;
  /** The interrupted run this one continues. */
  resumedFrom?: string;
  /** Why an automatic resume did not happen, when it could not. */
  resumeBlocked?: string;
}

export interface SourceInput {
  campaignId: string;
  campaignName: string;
  /** Derived client-side and shown before starting, so sent explicitly. */
  names: RoleNames;
  /**
   * Move leads only: a family a segment row points at without its original
   * being ticked. Its own leads are never read or moved — only the leads the
   * segment step moves into it are split across its copies.
   */
  arrivalsOnly?: boolean;
}

/** A campaign picked to receive leads, and the part it plays in its family. */
export interface AllocDestinationInput {
  campaignId: string;
  campaignName: string;
}

export interface AllocSourceProgress {
  campaignId: string;
  campaignName: string;
  leads: number;
}

export interface AllocDestinationProgress {
  campaignId: string;
  campaignName: string;
  /** Read off its own name: source | blue | optOut | blueOptOut | … */
  role: string;
  planned: number;
  moved: number;
  unmoved: number;
  /** Moved here by the interrupted run(s) this one continues. Not in `planned`. */
  carried?: number;
}

export interface AllocationProgress {
  segment: string;
  sources: AllocSourceProgress[];
  destinations: AllocDestinationProgress[];
  /** Leads read across every source. */
  leadsFound: number;
  /** Of those, the ones carrying the segment. */
  matched: number;
  /** Carried it but had no campaign to go to, so left where they were. */
  stranded: number;
  moved: number;
  state: PhaseState;
  /**
   * Every source and destination, checked once the leads have moved and
   * launched if it was not already running. Absent on runs from before the
   * check existed.
   */
  activation?: AllocActivation[];
}

/** The workspace flow's first step: every running parent campaign paused. Sub-sequences are left alone. */
export interface WorkspacePause {
  state: PhaseState;
  /** Running before, paused by this run. */
  paused: { campaignId: string; campaignName: string }[];
  /** Running before and could not be paused: they kept sending during the run. */
  failed: { campaignId: string; campaignName: string; error: string }[];
  /** Parent campaigns that weren't running, left as they were. */
  notRunning: number;
  /** The run was stopped: this many of the paused campaigns were launched again. */
  restored?: number;
}

/** The ESP app's Manual Run, started and waited for by the workspace flow. */
export interface EspRunProgress {
  state: PhaseState;
  /** The ESP app was busy with another run; this one waits its turn. */
  waiting?: boolean;
  startedAt?: number;
  finishedAt?: number;
  /** The ESP app's own report of the run. */
  report?: string;
  error?: string;
}

/** One campaign's check at the end of a fix run. */
export interface AllocActivation {
  campaignId: string;
  campaignName: string;
  side: "source" | "destination" | "workspace";
  /** Its status when checked, before anything was done: ACTIVE, PAUSED, DRAFT … */
  before?: string;
  /** Its status read back after launching. */
  after?: string;
  /** "done" = ACTIVE now (launched or already was); "error" = still not. */
  state: PhaseState;
  /** Launched by this run, rather than already running. */
  launched?: boolean;
  error?: string;
}

/** One campaign a build makes out of an original. */
export interface BuildCampaign {
  key: string;
  /** "O", "M", or null without the role split. */
  role: "O" | "M" | null;
  pool: "google" | "microsoft" | "mixed";
  name: string;
  /** The original itself, renamed — its leads stay where they are. */
  original?: boolean;
  campaignId?: string;
  /** A campaign of this name was already there and was used as-is. */
  reused?: boolean;
  planned: number;
  moved: number;
  unmoved?: number;
  /** Inboxes, ESP matching and pool tags set on it. */
  setup: PhaseState;
  state: PhaseState;
  error?: string;
}

export interface BuildSourceRun {
  campaignId: string;
  campaignName: string;
  state: PhaseState;
  leads: number;
  owner: number;
  marketing: number;
  google: number;
  /** Microsoft and every other provider: the 🔵 side. */
  microsoft: number;
  /** A role short of the minimum that joined the other. */
  merged?: { from: "O" | "M"; into: "O" | "M"; leads: number };
  /** The original was sending, and was paused so a NOT EDITED copy doesn't go out. */
  paused?: boolean;
  campaigns: BuildCampaign[];
}

export interface BuildProgress {
  roleSplit: boolean;
  sources: BuildSourceRun[];
  /** Workspace inboxes given their pool tag, so every campaign has senders. */
  inboxTags?: { state: PhaseState; tagged: number; untagged: number; error?: string };
}

export interface CampaignTypesStartPayload {
  /** Defaults to "create". */
  mode?: CampaignTypesMode;
  /** "build" only: split each original by job_title_category first. */
  roleSplit?: boolean;
  /** "fix" only: the segment whose leads are moved. */
  segment?: string;
  /** "fix" only: the campaigns they are moved into. */
  destinations?: AllocDestinationInput[];
  workspaceId: string;
  workspaceName: string;
  sources: SourceInput[];
  kinds: CampaignKind[];
  rules: SegmentRule[];
  /** Launch everything at the end. Off leaves the copies as drafts. */
  activate?: boolean;
  /**
   * Move runs from Add More Leads: a copy a family doesn't have is simply not
   * a destination, and leads whose segment no row covers stay in the source —
   * both shown on the page beforehand, so neither is reported as a problem.
   */
  onlyExisting?: boolean;
  /**
   * Move runs from Add More Leads: once the leads are in place, every campaign
   * in the workspace that isn't running — paused, completed or draft — is
   * launched, not only the ones that got leads. Archived ones are left alone.
   */
  activateWorkspace?: boolean;
  /**
   * Create all types and Add More Leads: the workspace flow. Every running
   * campaign in the workspace is paused first (sub-sequences untouched), the
   * run does its work, the ESP app's Manual Run is run for the workspace, and
   * then every campaign in it that isn't running is launched.
   */
  workspaceFlow?: boolean;
  /**
   * Resuming only: leads an interrupted run already moved, per original and
   * copy, so the split is finished rather than started over.
   */
  carry?: Record<string, Partial<Record<CreatedRole, number>>>;
  /** Resuming a move run only: the leads each arrivals-only original had taken in, by campaign id. */
  carryArrivals?: Record<string, string[]>;
  /** Resuming a fix run only: leads already moved, per destination campaign id. */
  carryAlloc?: Record<string, number>;
  /** Resuming only: the run this one continues. */
  resumedFrom?: string;
}
