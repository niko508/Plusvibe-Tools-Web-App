"use client";

import { useState } from "react";
import type { AllocActivation, BuildSourceRun, CampaignTypesJob, CampaignTypesStatus, PhaseState, SourceRun } from "@/lib/jobs/campaign-types-types";
import { JOB_PHASE_ORDER, PHASE_ORDER, jobPhaseLabel, phaseLabel } from "@/lib/jobs/campaign-types-types";
import { describeKinds } from "@/lib/campaign-types/kinds";
import { describeRule } from "@/lib/campaign-types/segments";
import { formatNumber } from "@/lib/format";
import { Spinner, RemoveJobButton } from "@/components/ui";
import { CheckIcon, AlertIcon, ChevronDownIcon } from "@/components/icons";

const STATUS_META: Record<CampaignTypesStatus, { label: string; className: string }> = {
  queued: { label: "Queued", className: "bg-muted text-muted-foreground" },
  running: { label: "Running", className: "bg-accent/10 text-accent" },
  done: { label: "Done", className: "bg-success/10 text-success" },
  aborted: { label: "Stopped", className: "bg-muted text-muted-foreground" },
  interrupted: { label: "Interrupted", className: "bg-warning/10 text-warning" },
  error: { label: "Error", className: "bg-danger/10 text-danger" },
};

export function JobCard({
  job,
  onAbort,
  onRemove,
  onResume,
  resuming,
}: {
  job: CampaignTypesJob;
  onAbort: (id: string) => void | Promise<void>;
  onRemove: (id: string) => void | Promise<void>;
  onResume?: (id: string) => void | Promise<void>;
  /** A continue is on its way for this run. */
  resuming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const status = STATUS_META[job.status] ?? STATUS_META.error;
  const running = job.status === "running";
  const queued = job.status === "queued";
  /** The workspace flow: pause first, the ESP Manual Run and the launch after. */
  const flow = job.request?.workspaceFlow === true;

  // A record persisted by an older build can be missing whole sections. The
  // server migrates what it loads, but normalising here too means a shape this
  // build has never seen degrades to an empty section instead of throwing and
  // taking the entire page down with it.
  const sources = job.sources ?? [];
  const segmenting = job.segmenting ?? { rules: [], leadsFound: 0, stayed: 0, unmapped: 0, unmappedSegments: [], plannedTotal: 0, processed: 0, moved: 0 };
  const rules = segmenting.rules ?? [];
  const tagging = job.tagging ?? { targets: [], tagsCreated: [] };
  const tagTargets = tagging.targets ?? [];
  const errors = job.errors ?? [];
  const phaseStates = job.phaseStates ?? { segmenting: "pending", building: "pending", tagging: "pending" };

  const sourcesDone = sources.filter((s) => s.state === "done" || s.state === "error").length;
  // A build keeps its originals and campaigns in its own section.
  const buildSources = job.build?.sources ?? [];
  const builtCampaigns = buildSources.flatMap((s) => s.campaigns ?? []);

  // A finished run folds to one line, so the list stays short. A run still
  // going, waiting, or cut off with something to do opens by itself; one that
  // finishes while the page is open stays as it was.
  const needsAction = job.status === "interrupted" && !job.resumedAs;
  const [expanded, setExpanded] = useState(() => running || queued || needsAction);
  const canFold = !running && !queued;
  const summary = [
    sources.length > 0 ? `${formatNumber(sources.length)} original${sources.length === 1 ? "" : "s"}` : null,
    buildSources.length > 0 ? `${formatNumber(buildSources.length)} original${buildSources.length === 1 ? "" : "s"}` : null,
    (() => {
      const made = sources.reduce((n, s) => n + (s.created ?? []).length, 0) + builtCampaigns.filter((c) => c.campaignId).length;
      return made > 0 ? `${formatNumber(made)} campaign${made === 1 ? "" : "s"}` : null;
    })(),
    segmenting.moved > 0 ? `${formatNumber(segmenting.moved)} leads sorted` : null,
    errors.length > 0 ? `${formatNumber(errors.length)} problem${errors.length === 1 ? "" : "s"}` : null,
  ].filter(Boolean);

  return (
    <div className={`pv-card ${expanded ? "p-4 sm:p-5" : "px-4 py-3 sm:px-5"}`} data-job={job.id} data-expanded={expanded}>
      <div
        className={`flex flex-wrap items-center justify-between gap-2 ${canFold ? "cursor-pointer select-none" : ""}`}
        role={canFold ? "button" : undefined}
        tabIndex={canFold ? 0 : undefined}
        aria-expanded={canFold ? expanded : undefined}
        onClick={canFold ? () => setExpanded((v) => !v) : undefined}
        onKeyDown={canFold ? (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setExpanded((v) => !v)) : undefined}
        data-job-toggle
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${status.className}`}>
            {running && <Spinner size={10} />} {status.label}
            {queued && job.queuePosition ? (job.queuePosition === 1 ? " · next" : ` · ${ordinal(job.queuePosition)} in line`) : ""}
          </span>
          <span className="truncate text-sm font-medium">{job.label}</span>
          {job.mode === "move" && (
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground" data-job-kind>
              {job.request?.onlyExisting ? "Add more leads" : "Move leads"}
            </span>
          )}
        </div>
        <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {!expanded && summary.length > 0 && <span className="hidden sm:inline" data-job-summary>{summary.join(" · ")} ·</span>}
          {relativeTime(job.createdAt)}
          {canFold && <ChevronDownIcon size={16} className={`transition-transform ${expanded ? "rotate-180" : ""}`} />}
        </span>
      </div>

      {expanded && (
      <>
      {job.mode === "move" && !running && !queued && <FinalAllocation job={job} />}

      {/* A fix run has one phase of its own: read, take the segment, move. */}
      {job.mode === "fix" && job.allocation && (
        <div className="mt-4 space-y-2 text-sm" data-allocation>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className="font-medium">
              Moving “{job.allocation.segment}” leads
            </span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {formatNumber(job.allocation.moved)} / {formatNumber(job.allocation.matched)} moved
              {job.allocation.stranded > 0 ? ` · ${formatNumber(job.allocation.stranded)} stayed put` : ""}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {formatNumber(job.allocation.leadsFound)} lead{job.allocation.leadsFound === 1 ? "" : "s"} read from{" "}
            {job.allocation.sources.map((x) => x.campaignName).join(", ") || "nothing"}
          </p>
          <div className="space-y-1">
            {job.allocation.destinations.map((d) => (
              <div key={d.campaignId} className="flex flex-wrap items-baseline justify-between gap-x-3 rounded-lg border border-border/70 px-2.5 py-1.5" data-alloc-dest={d.campaignId}>
                <span className="min-w-0 truncate text-xs">{d.campaignName}</span>
                <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                  {formatNumber(d.moved)} / {formatNumber(d.planned)}
                  {d.carried ? ` · +${formatNumber(d.carried)} earlier` : ""}
                  {d.unmoved > 0 ? ` · ${formatNumber(d.unmoved)} did not arrive` : ""}
                </span>
              </div>
            ))}
          </div>
          {job.allocation.activation && job.allocation.activation.length > 0 && (
            <ActivationList title="Activating every campaign" list={job.allocation.activation} />
          )}
        </div>
      )}

      {/* The workspace flow: the running campaigns paused first. Shown from
          the start, waiting, so a queued run says everything it will do. */}
      {(job.workspacePause || (flow && (running || queued))) && <PauseBlock job={job} />}

      {/* The three phases */}
      {job.mode !== "fix" && (
      <ol className="mt-4 space-y-2.5">
        {JOB_PHASE_ORDER.map((phase, i) => {
          const state = phaseStates[phase] ?? "pending";
          let summary = "";
          if (state === "skipped") summary = phase === "segmenting" ? "No segments" : "skipped";
          else if (state !== "pending") {
            if (phase === "segmenting") {
              summary =
                state === "running" && segmenting.plannedTotal > 0
                  ? `${formatNumber(segmenting.processed)} / ${formatNumber(segmenting.plannedTotal)} leads`
                  : segmentSummary(segmenting);
            } else if (phase === "building" && job.mode === "build") {
              const done = buildSources.filter((s) => s.state === "done" || s.state === "error" || s.state === "skipped").length;
              summary = `${done} / ${buildSources.length} original${buildSources.length === 1 ? "" : "s"} · ${formatNumber(builtCampaigns.filter((c) => c.campaignId).length)} campaigns`;
            } else if (phase === "building") {
              summary = `${sourcesDone} / ${sources.length} original${sources.length === 1 ? "" : "s"}`;
            } else if (job.mode === "build") {
              const set = builtCampaigns.filter((c) => c.setup === "done").length;
              summary = `${set} / ${builtCampaigns.length} given inboxes, ESP matching and pool tags${tagging.tagsCreated?.length ? ` · created ${tagging.tagsCreated.join(", ")}` : ""}`;
            } else {
              const done = tagTargets.filter((t) => t.state === "done").length;
              const removed = tagTargets.filter((t) => t.removed).length;
              summary = `${done} / ${tagTargets.length} tagged${removed ? ` · ${removed} had the other pool's tag taken off` : ""}${tagging.tagsCreated?.length ? ` · created ${tagging.tagsCreated.join(", ")}` : ""}`;
            }
          }
          return (
            <li key={phase} className="flex gap-3">
              <StepBullet index={i + 1} state={state} isCurrent={running && job.phase === phase} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className={`text-sm ${state === "pending" ? "text-muted-foreground" : "font-medium"}`}>{jobPhaseLabel(phase, job.mode)}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{summary}</span>
                </div>
                {phase === "segmenting" && segmenting.plannedTotal > 0 && (
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-accent transition-all duration-300"
                      style={{ width: `${Math.round((segmenting.processed / segmenting.plannedTotal) * 100)}%` }}
                    />
                  </div>
                )}
                {phase === "segmenting" && rules.length > 0 && state !== "pending" && state !== "skipped" && (
                  <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4" data-segment-tiles>
                    {rules.map((r, j) => (
                      <Metric
                        key={j}
                        label={describeRule(r)}
                        sub={`${formatNumber(r.moved)} of ${formatNumber(r.planned)} moved${r.unmoved ? ` · ${formatNumber(r.unmoved)} stayed` : ""}`}
                        value={r.planned}
                        tone={r.state === "error" ? "danger" : undefined}
                      />
                    ))}
                  </div>
                )}
                {phase === "building" && state !== "pending" && job.mode === "build" && (
                  <div className="mt-2 space-y-2">
                    {job.build?.inboxTags && job.build.inboxTags.tagged > 0 && (
                      <p className="text-[11px] text-muted-foreground">
                        {formatNumber(job.build.inboxTags.tagged)} inbox{job.build.inboxTags.tagged === 1 ? "" : "es"} given their pool tag first, so every campaign has senders.
                      </p>
                    )}
                    {buildSources.map((s) => (
                      <BuildBlock key={s.campaignId} source={s} roleSplit={job.build?.roleSplit === true} />
                    ))}
                  </div>
                )}
                {phase === "building" && state !== "pending" && job.mode !== "build" && (
                  <div className="mt-2 space-y-2">
                    {sources.map((s) => (
                      <SourceBlock key={s.campaignId || s.campaignName} source={s} mode={job.mode} running={running} />
                    ))}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      )}

      {/* The workspace flow: the ESP app's Manual Run once the leads are in place. */}
      {(job.espRun || (flow && (running || queued))) && <EspBlock job={job} />}

      {/* The whole workspace launched at the end. */}
      {job.workspaceActivation && job.workspaceActivation.length > 0 ? (
        <div className="mt-3 rounded-xl border border-border p-3" data-workspace-activation>
          <ActivationList title="Launching every campaign in the workspace" list={job.workspaceActivation} />
        </div>
      ) : (
        (flow || job.request?.activateWorkspace) &&
        (running || queued) && (
          <div className="mt-3 rounded-xl border border-border p-3 text-xs" data-workspace-activation-pending>
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <span className="flex items-center gap-2 font-medium text-muted-foreground">
                <StateIcon state="pending" /> Launching every campaign in the workspace
              </span>
              <span className="text-muted-foreground">at the end</span>
            </div>
          </div>
        )
      )}

      {errors.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {errors.slice(0, open ? undefined : 2).map((e, i) => (
            <p key={i} className="flex gap-1.5 text-xs text-warning">
              <AlertIcon size={13} className="mt-0.5 shrink-0" />
              <span>{e}</span>
            </p>
          ))}
          {errors.length > 2 && !open && (
            <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setOpen(true)}>
              {errors.length - 2} more
            </button>
          )}
        </div>
      )}

      {queued && (
        <p className="mt-2 text-xs text-muted-foreground">
          Waiting for the job ahead to finish. Nothing has been created for this one yet — jobs run one at a time so the campaigns come out in order.
        </p>
      )}

      {job.status === "interrupted" && (
        <p className="mt-2 text-xs text-warning" data-interrupted>
          {job.resumedAs && job.resumedAs !== "pending"
            ? job.startedAt
              ? "Interrupted by a server restart, and picked up again as the run above — it finishes the split this one started. Nothing to do here."
              : "Still queued when the server restarted, so it was queued again as the run above. Nothing to do here."
            : resuming
              ? "Interrupted by a server restart — picking it up again…"
              : job.startedAt
                ? "Interrupted by a server restart. Leads already moved are in their new campaigns. It carries on here by itself as soon as the server is back; Continue does it now."
                : "Still queued when the server restarted, so it never began. Nothing was created — continue to queue it again."}
        </p>
      )}
      {(job.resumes?.length ?? 0) > 0 && job.status !== "interrupted" && (
        <p className="mt-2 text-xs text-muted-foreground" data-resumed>
          {job.resumes!.length === 1 ? "A server restart cut this run off and it carried on" : `Server restarts cut this run off ${job.resumes!.length} times and it carried on each time`}
          , counting the leads already moved, so the split comes out as one.
        </p>
      )}
      {job.resumedFrom && (
        <p className="mt-2 text-xs text-muted-foreground" data-resumed-from>
          Continues a run a server restart cut off. The leads that run had already moved are counted, so the split comes out
          as one.
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {running || queued ? (
          <button type="button" className="pv-btn-ghost" onClick={() => onAbort(job.id)}>
            {queued ? "Cancel" : "Stop task"}
          </button>
        ) : (
          <>
            {job.status === "interrupted" && !job.resumedAs && onResume && (
              <button type="button" className="pv-btn-primary" data-resume disabled={resuming} onClick={() => onResume(job.id)}>
                {resuming ? <Spinner size={12} /> : null} Continue run
              </button>
            )}
            <RemoveJobButton onRemove={() => onRemove(job.id)} />
          </>
        )}
        <button type="button" className="pv-btn-ghost" onClick={() => setOpen((v) => !v)}>
          {open ? "Hide details" : "Details"}
        </button>
      </div>

      {open && (
        <div className="mt-3 space-y-3 rounded-xl border border-border p-3 text-xs">
          <Detail label="Workspace" value={job.workspaceName || "—"} />
          <Detail label="Campaign types" value={job.mode === "build" ? `${job.build?.roleSplit ? "Owner / Marketing, " : ""}Google / Microsoft — NOT EDITED drafts` : describeKinds(job.kinds ?? []) || "—"} />
          {rules.length > 0 && (
            <Detail
              label="Segments"
              value={`${formatNumber(segmenting.leadsFound)} leads read · ${segmentSummary(segmenting)}${
                segmenting.unmappedSegments?.length ? ` · not on any row: ${segmenting.unmappedSegments.map((s) => `"${s}"`).join(", ")}` : ""
              }`}
            />
          )}
          {sources.map((s) => (
            <SourceDetails key={s.campaignId || s.campaignName} source={s} many={sources.length > 1} />
          ))}
          {tagTargets.map((t) => (
            <Detail
              key={`tag-${t.campaignId}`}
              label={`${t.tag} · ${shortName(t.name)}`}
              value={t.state === "error" ? t.error || "failed" : t.removed ? `${t.state} · ${t.removed} taken off` : t.state}
            />
          ))}
        </div>
      )}
      </>
      )}
    </div>
  );
}

/** One original inside the building phase: its four steps and where its leads went. */
/**
 * Where every lead ended up, campaign by campaign — the answer to "what did
 * that run do" once it has finished. Counts are what landed; a lead that could
 * not be moved stayed in its family's original and is counted there.
 */
function FinalAllocation({ job }: { job: CampaignTypesJob }) {
  const families = (job.sources ?? []).filter((s) => (s.moving?.plannedTotal ?? 0) > 0 || (s.moving?.staysInSource ?? 0) > 0);
  if (families.length === 0) return null;
  const rules = job.segmenting?.rules ?? [];
  return (
    <div className="mt-4 rounded-xl border border-border/70 p-3" data-final-allocation>
      <div className="mb-2 text-xs font-medium">Final allocation</div>
      <div className="space-y-3">
        {families.map((s) => {
          const targets = (s.moving?.targets ?? []).filter((t) => t.state !== "skipped");
          const unmovedTotal = targets.reduce((n, t) => n + (t.unmoved ?? 0), 0);
          const kept = (s.moving?.staysInSource ?? 0) + unmovedTotal;
          const total = kept + targets.reduce((n, t) => n + t.moved + (t.carried ?? 0), 0);
          const segs = rules.filter((r) => r.campaignId === s.campaignId && r.segment).map((r) => r.segment);
          return (
            <div key={s.campaignId} data-final-family={s.campaignId}>
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                <span className="font-medium">
                  {s.campaignName}
                  {segs.length > 0 && <span className="font-normal text-muted-foreground"> · {segs.join(", ")}</span>}
                </span>
                <span className="tabular-nums text-muted-foreground">{formatNumber(total)} leads</span>
              </div>
              <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                <li className="flex justify-between gap-2">
                  <span className="truncate">{s.campaignName}</span>
                  <span className="shrink-0 tabular-nums">{formatNumber(kept)}</span>
                </li>
                {targets.map((t) => (
                  <li key={t.role} className={`flex justify-between gap-2 ${t.state === "error" ? "text-danger" : ""}`}>
                    <span className="truncate">{t.name}</span>
                    <span className="shrink-0 tabular-nums">
                      {formatNumber(t.moved + (t.carried ?? 0))}
                      {t.unmoved ? ` · ${formatNumber(t.unmoved)} could not be moved` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
      {(job.errors ?? []).length === 0 && <p className="mt-2 text-[11px] text-success">No problems.</p>}
    </div>
  );
}

function SourceBlock({ source, mode, running }: { source: SourceRun; mode: CampaignTypesJob["mode"]; running: boolean }) {
  const moving = source.moving ?? { targets: [], staysInSource: 0, processed: 0, plannedTotal: 0 };
  const targets = moving.targets ?? [];
  const created = source.created ?? [];
  const activation = source.activation ?? [];
  const phaseStates = source.phaseStates ?? { sorting: "pending", duplicating: "pending", moving: "pending", activating: "pending" };
  return (
    <div className="rounded-xl border border-border/70 p-2.5" data-source-block={source.campaignId}>
      <div className="mb-2 flex items-center gap-2">
        <span className="truncate text-xs font-medium">{source.campaignName}</span>
        {source.arrivalsOnly && (
          <span className="shrink-0 text-[11px] text-muted-foreground" data-arrivals-only>
            only the {formatNumber(source.arrivals?.length ?? 0)} lead{(source.arrivals?.length ?? 0) === 1 ? "" : "s"} moved in
          </span>
        )}
        {source.convert?.state === "done" && source.convert.renamed && (
          <span className="truncate text-[11px] text-muted-foreground" data-renamed-to>
            → {source.convert.to}
          </span>
        )}
        {source.state === "error" && <span className="shrink-0 rounded-full bg-danger/10 px-2 py-0.5 text-[11px] text-danger">problem</span>}
        {source.state === "done" && <CheckIcon size={13} className="shrink-0 text-success" />}
        {source.state === "running" && <Spinner size={11} />}
      </div>
      <ol className="space-y-1.5">
        {PHASE_ORDER.map((phase, i) => {
          const state = phaseStates[phase] ?? "pending";
          return (
            <li key={phase} className="flex items-center gap-2">
              <StepBullet index={i + 1} state={state} isCurrent={running && source.state === "running" && source.phase === phase} small />
              <span className={`flex-1 text-xs ${state === "pending" ? "text-muted-foreground" : ""}`}>{phaseLabel(phase, mode)}</span>
              <span className="text-[11px] tabular-nums text-muted-foreground">{phaseSummary({ created, activation, moving, sorting: source.sorting }, phase, state, mode)}</span>
            </li>
          );
        })}
      </ol>
      {moving.plannedTotal > 0 && (
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Metric label={shortName(source.convert?.state === "done" ? source.convert.to : source.campaignName)} sub="stays put" value={moving.staysInSource} />
          {targets
            .filter((t) => t.state !== "skipped")
            .map((t) => (
              <Metric
                key={t.role}
                label={shortName(t.name)}
                sub={`${formatNumber(t.moved)} of ${formatNumber(t.planned)} moved${t.carried ? ` · +${formatNumber(t.carried)} earlier` : ""}${t.unmoved ? ` · ${formatNumber(t.unmoved)} stayed` : ""}`}
                // A continued run shows the copy's whole share, earlier moves included.
                value={t.planned + (t.carried ?? 0)}
                tone={t.state === "error" ? "danger" : undefined}
              />
            ))}
        </div>
      )}
    </div>
  );
}

function SourceDetails({ source, many }: { source: SourceRun; many: boolean }) {
  const sorting = source.sorting ?? { leadsFound: 0, microsoft: 0, other: 0, domainsTotal: 0, domainsResolved: 0, unresolvedDomains: 0, fromLeadField: 0 };
  const created = source.created ?? [];
  const activation = source.activation ?? [];
  return (
    <div className="space-y-2 border-t border-border/60 pt-2 first:border-t-0 first:pt-0">
      {many && <div className="font-medium">{source.campaignName}</div>}
      <Detail label="Leads sorted" value={`${formatNumber(sorting.leadsFound)} not-contacted · ${sortBreakdown(sorting)}`} />
      <Detail
        label="Domains resolved"
        value={`${formatNumber(sorting.domainsResolved)} / ${formatNumber(sorting.domainsTotal)}${sorting.unresolvedDomains > 0 ? ` · ${formatNumber(sorting.unresolvedDomains)} unresolved` : ""}`}
      />
      {source.convert && (
        <Detail
          label={`Original → ${source.convert.to}`}
          value={
            source.convert.state === "error"
              ? source.convert.error || "failed"
              : source.convert.state !== "done"
                ? source.convert.state
                : [
                    source.convert.applied.length > 0
                      ? (source.convert.replaced.length > 0 ? `opt-out updated to the new text on step 1 ${source.convert.replaced.join(", ")}` : "") +
                        (source.convert.applied.length > source.convert.replaced.length
                          ? `${source.convert.replaced.length > 0 ? "; " : ""}opt-out added to step 1 ${source.convert.applied.filter((l) => !source.convert!.replaced.includes(l)).join(", ")}`
                          : "")
                      : null,
                    source.convert.alreadyPresent.length > 0 ? `already had it on ${source.convert.alreadyPresent.join(", ")}` : null,
                    source.convert.renamed ? "renamed" : "already had the Opt Out name",
                  ]
                    .filter(Boolean)
                    .join(" · ")
          }
          mono
        />
      )}
      {created.map((c) => (
        <Detail
          key={c.role}
          label={c.name}
          value={c.state === "error" ? c.error || "failed" : c.state === "skipped" ? `skipped — ${c.error ?? "not found"}` : c.reused ? "already existed — reused" : c.campaignId ? "duplicated with sub-sequences" : c.state}
          mono
        />
      ))}
      {created
        .filter((c) => c.optOut)
        .map((c) => (
          <Detail
            key={`optout-${c.role}`}
            label={`Opt-out copy · ${shortName(c.name)}`}
            value={
              c.optOut!.state === "error"
                ? c.optOut!.error || "failed"
                : c.optOut!.applied.length > 0
                  ? (c.optOut!.replaced ?? []).length > 0
                    ? `updated to the new text on step 1 ${c.optOut!.replaced!.join(", ")}` +
                      (c.optOut!.applied.length > c.optOut!.replaced!.length
                        ? `; added to ${c.optOut!.applied.filter((l) => !c.optOut!.replaced!.includes(l)).join(", ")}`
                        : "")
                    : `added to step 1 ${c.optOut!.applied.join(", ")}`
                  : c.optOut!.alreadyPresent.length > 0
                    ? `already present on ${c.optOut!.alreadyPresent.join(", ")}`
                    : c.optOut!.state
            }
          />
        ))}
      {created
        .filter((c) => c.signature)
        .map((c) => (
          <Detail
            key={`signature-${c.role}`}
            label={`Sign-off · ${shortName(c.name)}`}
            value={
              c.signature!.state === "error"
                ? c.signature!.error || "failed"
                : [
                    c.signature!.applied.length > 0 ? `swapped on step 1 ${c.signature!.applied.join(", ")}` : null,
                    c.signature!.alreadyPresent.length > 0 ? `already signed on ${c.signature!.alreadyPresent.join(", ")}` : null,
                    // Worth its own clause: these variations send exactly as
                    // the source does, which is the one outcome someone would
                    // not expect from a Signature campaign.
                    c.signature!.missing.length > 0 ? `nothing to swap on ${c.signature!.missing.join(", ")}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || c.signature!.state
            }
          />
        ))}
      {activation.map((a) => (
        <Detail key={`launch-${a.role}`} label={`Activate · ${shortName(a.name)}`} value={a.state === "error" ? a.error || "failed" : a.state} />
      ))}
    </div>
  );
}

function StepBullet({ index, state, isCurrent, small }: { index: number; state: PhaseState; isCurrent: boolean; small?: boolean }) {
  const base = `flex shrink-0 items-center justify-center rounded-full font-medium ${small ? "h-5 w-5 text-[10px]" : "h-6 w-6 text-[11px]"}`;
  const icon = small ? 11 : 13;
  if (state === "done") {
    return (
      <span className={`${base} bg-success/15 text-success`}>
        <CheckIcon size={icon} />
      </span>
    );
  }
  if (state === "error") {
    return (
      <span className={`${base} bg-danger/15 text-danger`}>
        <AlertIcon size={icon} />
      </span>
    );
  }
  if (state === "skipped") {
    return (
      <span className={`${base} bg-muted text-muted-foreground`} title="Skipped">
        –
      </span>
    );
  }
  if (state === "running" || isCurrent) {
    return (
      <span className={`${base} bg-accent/15 text-accent`}>
        <Spinner size={small ? 10 : 12} />
      </span>
    );
  }
  return <span className={`${base} bg-muted text-muted-foreground`}>{index}</span>;
}

/** "1,234 moved · 300 already in place · 12 on no row" */
function segmentSummary(s: CampaignTypesJob["segmenting"]): string {
  const parts = [`${formatNumber(s.moved)} moved`];
  if (s.stayed > 0) parts.push(`${formatNumber(s.stayed)} already in place`);
  if (s.unmapped > 0) parts.push(`${formatNumber(s.unmapped)} on no row`);
  if (s.unmoved) parts.push(`${formatNumber(s.unmoved)} could not move`);
  return parts.join(" · ");
}

/**
 * The one-line summary shown to the right of each of an original's steps.
 *
 * Takes the already-normalised pieces rather than the raw record, so it cannot
 * be handed one with a section missing.
 */
function phaseSummary(
  parts: { created: SourceRun["created"]; activation: SourceRun["activation"]; moving: SourceRun["moving"]; sorting: SourceRun["sorting"] },
  phase: (typeof PHASE_ORDER)[number],
  state: PhaseState,
  mode: CampaignTypesJob["mode"]
): string {
  if (state === "pending") return "";
  if (state === "skipped") return "skipped";

  if (phase === "sorting") {
    const s = parts.sorting;
    if (state === "running" && s.domainsTotal > 0) return `${formatNumber(s.domainsResolved)} / ${formatNumber(s.domainsTotal)} domains`;
    if (s.leadsFound === 0) return state === "done" ? "no leads found" : "";
    return sortBreakdown(s);
  }

  if (phase === "duplicating") {
    const done = parts.created.filter((c) => c.state === "done").length;
    if (mode === "move") return `${done} / ${parts.created.length} found`;
    const reused = parts.created.filter((c) => c.reused).length;
    const base = `${done} / ${parts.created.length} campaigns`;
    return reused > 0 ? `${base} · ${reused} reused` : base;
  }

  if (phase === "activating") {
    const done = parts.activation.filter((a) => a.state === "done").length;
    return `${done} / ${parts.activation.length} launched`;
  }

  return `${formatNumber(parts.moving.processed)} / ${formatNumber(parts.moving.plannedTotal)} leads`;
}

function Metric({ label, sub, value, tone }: { label: string; sub: string; value: number; tone?: "danger" }) {
  return (
    <div className="rounded-xl border border-border p-2.5">
      <div className="truncate text-[11px] text-muted-foreground" title={label}>
        {label}
      </div>
      <div className={`mt-0.5 text-lg font-semibold tabular-nums ${tone === "danger" ? "text-danger" : ""}`}>{formatNumber(value)}</div>
      <div className="text-[11px] text-muted-foreground">{sub}</div>
    </div>
  );
}

function Detail({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <span className="shrink-0 text-muted-foreground">{label}:</span>
      <span className={mono ? "font-mono" : ""}>{value}</span>
    </div>
  );
}

/**
 * "7,779 Microsoft · 5,000 Google · 1,544 other". The oldest records have no
 * Google count — their "other" was everything that was not Microsoft.
 */
function sortBreakdown(s: SourceRun["sorting"]): string {
  const parts = [`${formatNumber(s.microsoft)} Microsoft`];
  if (typeof s.google === "number") parts.push(`${formatNumber(s.google)} Google`);
  parts.push(`${formatNumber(s.other)} other`);
  return parts.join(" · ");
}

/** Trims a long campaign name down to something that fits a metric tile. */
function shortName(name: string): string {
  return name.length > 28 ? `${name.slice(0, 27)}…` : name;
}

/** "2nd", "3rd" — the queue never gets long enough for the teens to matter. */
function ordinal(n: number): string {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th");
  return `${n}${suffix}`;
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const POOL_MARK: Record<string, string> = { google: "🟡", microsoft: "🔵", mixed: "🟡🔵" };

/** One original in a build: how its leads split, and the campaigns it became. */
function BuildBlock({ source, roleSplit }: { source: BuildSourceRun; roleSplit: boolean }) {
  const r = source.merged;
  return (
    <div className="rounded-xl border border-border p-3" data-build-source={source.campaignId}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium">
          <StateIcon state={source.state} />
          <span className="truncate">{source.campaignName}</span>
        </span>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {formatNumber(source.leads)} leads
          {roleSplit ? ` · ${formatNumber(source.owner)} Owner · ${formatNumber(source.marketing)} Marketing` : ""} · {formatNumber(source.google)} Google ·{" "}
          {formatNumber(source.microsoft)} Microsoft & other
        </span>
      </div>
      {r && (
        <p className="mt-1 text-[11px] text-muted-foreground">
          {formatNumber(r.leads)} {r.from === "M" ? "Marketing" : "Owner"} lead{r.leads === 1 ? "" : "s"} — under the minimum — joined the{" "}
          {r.into === "M" ? "Marketing" : "Owner"} campaign.
        </p>
      )}
      {source.paused && <p className="mt-1 text-[11px] text-muted-foreground">The original was running and was paused, so its old copy doesn&apos;t go out.</p>}
      <div className="mt-2 space-y-1">
        {(source.campaigns ?? []).map((c) => (
          <div key={c.key} className="flex flex-col gap-0.5 rounded-lg border border-border/70 px-2.5 py-1.5 sm:flex-row sm:items-center sm:justify-between" data-build-campaign={c.key}>
            <span className="flex min-w-0 items-center gap-1.5 text-xs">
              <StateIcon state={c.state} />
              <span className="truncate font-mono">{c.name}</span>
            </span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {c.original ? "the original, renamed" : c.reused ? "existed — reused" : "created"} ·{" "}
              {c.original ? `${formatNumber(c.planned)} leads stay in it` : `${formatNumber(c.moved)} / ${formatNumber(c.planned)} leads`}
              {c.unmoved ? ` · ${formatNumber(c.unmoved)} stayed` : ""} · {POOL_MARK[c.pool]} inboxes
              {c.setup === "error" ? " · setup failed" : ""}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function StateIcon({ state }: { state: PhaseState }) {
  if (state === "done") return <CheckIcon size={13} className="text-success" />;
  if (state === "error") return <AlertIcon size={13} className="text-danger" />;
  if (state === "running") return <Spinner size={11} />;
  return <span className="inline-block h-3.5 w-3.5 rounded-full border border-border" />;
}

/** The workspace flow's first step. Waiting until the run gets to it. */
function PauseBlock({ job }: { job: CampaignTypesJob }) {
  const wp = job.workspacePause ?? { state: "pending" as PhaseState, paused: [], failed: [], notRunning: 0 };
  const paused = wp.paused ?? [];
  const failed = wp.failed ?? [];
  return (
    <div className="mt-3 rounded-xl border border-border p-3 text-xs" data-workspace-pause data-state={wp.state}>
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <span className={`flex items-center gap-2 font-medium ${wp.state === "pending" ? "text-muted-foreground" : ""}`}>
          <StateIcon state={wp.state} /> Pausing the workspace
        </span>
        <span className="tabular-nums text-muted-foreground">
          {wp.state === "pending" ? "first" : `${formatNumber(paused.length)} paused`}
          {wp.notRunning ? ` · ${formatNumber(wp.notRunning)} weren't running` : ""}
          {failed.length ? ` · ${formatNumber(failed.length)} couldn't be paused` : ""}
        </span>
      </div>
      {failed.map((f) => (
        <p key={f.campaignId} className="mt-1 text-danger">
          {f.campaignName} · {f.error}
        </p>
      ))}
      {wp.restored !== undefined && (
        <p className="mt-1 text-muted-foreground" data-restored>
          Stopped — {formatNumber(wp.restored)} of the {formatNumber(paused.length)} paused campaign{paused.length === 1 ? " was" : "s were"} launched again.
        </p>
      )}
    </div>
  );
}

/** The ESP app's Manual Run for this workspace. Waiting until the run gets to it. */
function EspBlock({ job }: { job: CampaignTypesJob }) {
  const es = job.espRun ?? { state: "pending" as PhaseState };
  const took = es.startedAt && es.finishedAt ? Math.max(1, Math.round((es.finishedAt - es.startedAt) / 60_000)) : null;
  return (
    <div className="mt-3 rounded-xl border border-border p-3 text-xs" data-esp-run data-state={es.state}>
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <span className={`flex items-center gap-2 font-medium ${es.state === "pending" ? "text-muted-foreground" : ""}`}>
          <StateIcon state={es.state} /> ESP Manual Run
        </span>
        <span className="text-muted-foreground">
          {es.state === "running"
            ? es.waiting
              ? "waiting — the ESP app is busy with another run"
              : "running in the ESP app…"
            : es.state === "done"
              ? `done${took ? ` in about ${took} min` : ""}`
              : es.state === "error"
                ? "didn't finish"
                : "once the leads are in place"}
        </span>
      </div>
      {es.error && <p className="mt-1 text-danger">{es.error}</p>}
      {es.report && (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-muted-foreground">The ESP app&apos;s report</summary>
          <pre className="pv-scroll mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-muted/40 p-2 font-mono text-[11px]">{es.report}</pre>
        </details>
      )}
    </div>
  );
}

/** Campaigns checked and launched at the end of a run, each with how it ended. */
function ActivationList({ title, list }: { title: string; list: AllocActivation[] }) {
  // A whole workspace is a long list: the ones that were already running are
  // counted rather than listed once the run is over.
  const settled = list.every((a) => a.state === "done" || a.state === "error");
  const quiet = settled && list.length > 12 ? list.filter((a) => a.state === "done" && !a.launched) : [];
  const shown = quiet.length > 0 ? list.filter((a) => !quiet.includes(a)) : list;
  return (
            <div className="space-y-1 pt-1" data-alloc-activation>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="text-xs font-medium">{title}</span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {formatNumber(list.filter((a) => a.state === "done").length)} /{" "}
                  {formatNumber(list.length)} active
                </span>
              </div>
              {shown.map((a) => (
                <div
                  key={a.campaignId}
                  className="flex items-start gap-2 text-xs"
                  data-alloc-active={a.campaignId}
                  data-state={a.state}
                >
                  <span className="mt-0.5 shrink-0">
                    {a.state === "done" ? (
                      <CheckIcon size={13} className="text-success" />
                    ) : a.state === "error" ? (
                      <AlertIcon size={13} className="text-danger" />
                    ) : a.state === "running" ? (
                      <Spinner size={11} />
                    ) : (
                      <span className="inline-block h-3.5 w-3.5 rounded-full border border-border" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="break-words">{a.campaignName}</span>
                    <span className="text-muted-foreground">
                      {" · "}
                      {a.state === "error"
                        ? a.error ?? "not active"
                        : a.state === "done"
                          ? a.launched
                            ? `launched (was ${(a.before ?? "?").toLowerCase()})`
                            : "already active"
                          : a.side === "workspace"
                            ? "waiting"
                            : a.side}
                    </span>
                  </span>
                </div>
              ))}
              {quiet.length > 0 && (
                <p className="text-[11px] text-muted-foreground" data-already-active>
                  {formatNumber(quiet.length)} more {quiet.length === 1 ? "was" : "were"} already active.
                </p>
              )}
            </div>
  );
}
