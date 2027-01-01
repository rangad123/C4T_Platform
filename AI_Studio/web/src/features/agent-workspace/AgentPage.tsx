import { CalendarClock, History } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Job, PreflightResult } from "../../api";
import { firstBlocker } from "../../../../src/engine/preflight/types.js";
import { ProjectHub, type HubSection } from "../../components/ProjectHub";
import { Badge, Callout, Disclosure, EmptyState, ErrorState, ListSkeleton } from "../../components/ui";
import { friendlyError, isActive } from "../../lib/labels";
import { BadgeKey } from "../../components/Tooltip";
import { useFetch } from "../../lib/hooks";
import { useHere } from "../auth/project-access";
import { routes, type AgentTab } from "../../lib/router";
import { ExplorerKnowledge } from "../explore/ExplorerKnowledge";
import { CandidateFindings } from "../runs/CandidateFindings";
import { RunDetail } from "../runs/RunDetail";
import { RelTime } from "../runs/RunTime";
import type { AgentDetail, AgentId } from "../testing-agents/testing-agents";
import { AgentDefaults } from "./AgentSettings";
import { AGENT_VIEWS } from "./registry";
import { AgentReportView } from "./report/AgentReportView";
import { PreflightCheck, RunAgentLink, RunBlocker, RunPreflight } from "./Preflight";
import { RunStatus } from "./RunStatus";
import { RunFailed } from "./RunFailed";
import { failedWhy, hasResults, preflightOf, runHelp, runStatusOf, statusWords, type AgentRun, type WorkspaceAnswer } from "./workspace";
import { pagesNotChecked } from "../../../../src/platform/testing-agents/rule-based.js";
import "./workspace.css";

/**
 * One testing agent of a project with the Agent Workspace (SPEC §2): Outcome (its result only), Runs (its runs only) and Settings (its own
 * saved defaults, its schedules and the inputs it uses; the old Setup tab), under the project's Workspace tab. What each tab shows is the agent's own file in ./agents (registry.ts).
 */
export function AgentPage({ id, agentId, tab, runId }: { id: string; agentId: string; tab: AgentTab; runId?: string }) {
    // Its own card only, polled only while its own run is going.
    const ws = useFetch<WorkspaceAnswer>(`/projects/${id}/workspace?agent=${encodeURIComponent(agentId)}`, (d) => (d?.agents.some((a) => a.id === agentId && a.status === "running") ? 3000 : null));
    const a = ws.data?.agents.find((x) => x.id === agentId);
    const view = AGENT_VIEWS[agentId as AgentId] ?? null;
    const missing = Boolean(ws.data && !a) || Boolean(ws.error);
    // The Outcome tab's checks: while they say a required item is not ready, Run says so instead of starting a run that cannot start.
    const [pf, setPf] = useState<PreflightResult | null>(null);
    // Bumped by each save of the agent's settings: "What it uses" reads them again (its own read would keep the old answer).
    const [saves, setSaves] = useState(0);
    const blocker = pf?.readiness === "blocked" ? firstBlocker(pf.items) : undefined;
    const body = (render: () => JSX.Element) => () =>
        missing ? <ErrorState error={friendlyError(ws.error?.message ?? "This testing agent is not one of this project's agents.")} onRetry={ws.error ? () => void ws.reload() : undefined} /> : !a ? <ListSkeleton rows={3} /> : render();
    const sections: HubSection[] = [
        {
            key: "outcome",
            label: "Outcome",
            hint: "What this agent found: its result only",
            render: body(() => (
                <div className="stack">
                    {/* Before Run: the checks its start makes, so a missing piece shows here and not inside a failed report. */}
                    {a!.status !== "running" && <OwnChecks projectId={id} agentId={agentId} onResult={setPf} />}
                    {view ? (
                        <RunResults projectId={id} agentId={agentId} job={a!.lastRun} onStarted={() => void ws.reload()}>
                            <view.Outcome projectId={id} />
                            {a!.runs > 0 && <FoldedReport key={`report-${a!.runs}-${a!.status}`} projectId={id} agentId={agentId} />}
                        </RunResults>
                    ) : (
                        <NotShownYet name={a!.name} />
                    )}
                    {/* What a check agent found, to Confirm, call Not a bug or file as an issue; shown only when it found any. */}
                    {/* Keyed like the report: it reads once, so a run that ends while the page is open would not show what it found. */}
                    {agentId !== "test-generation" && <CandidateFindings key={`findings-${a!.runs}-${a!.status}`} projectId={id} agentId={agentId} byRules={a!.lastRun?.byRules} explores={false} />}
                </div>
            )),
        },
        {
            key: "runs",
            label: "Runs",
            hint: "This agent’s runs only",
            render: body(() =>
                runId ? (
                    // Keyed by the run: Retry opens the new run's page, whose parts must not keep the failed run's answers.
                    <div className="stack" key={runId}>
                        <RunResultsOf projectId={id} agentId={agentId} jobId={runId} onStarted={() => void ws.reload()}>
                            {view?.Run ? <view.Run projectId={id} jobId={runId} /> : <RunDetail id={id} jobId={runId} />}
                            {view && <FoldedReport key={`report-${runId}-${a!.status}`} projectId={id} agentId={agentId} runId={runId} />}
                        </RunResultsOf>
                        {/* What this run knew and reused (RunDetail has it already); it shows itself only when the run recorded something.
                            Not on a Test Case Generation run: its page shows only what it added to the tree (founder, case-agent-run-ui OLD_RUN_WORDS). */}
                        {view?.Run && agentId !== "test-generation" && <ExplorerKnowledge projectId={id} jobId={runId} />}
                    </div>
                ) : view?.Runs ? (
                    <view.Runs projectId={id} />
                ) : (
                    <AgentRuns projectId={id} agentId={agentId} />
                ),
            ),
        },
        {
            key: "settings",
            label: "Settings",
            hint: "How this agent runs, its schedules, and what it uses",
            render: body(() => (
                <div className="stack" data-testid="agent-settings">
                    <AgentDefaults projectId={id} agentId={agentId} onSaved={() => setSaves((n) => n + 1)} />
                    <AgentSchedulesLink projectId={id} agentId={agentId} />
                    <h3 className="t-section">What it uses</h3>
                    {view?.Setup ? <view.Setup key={saves} projectId={id} /> : <AgentNeeds projectId={id} agentId={agentId} needs={a!.needs} />}
                </div>
            )),
        },
    ];
    const s = a ? statusWords(a) : null;
    // The page's Run buttons, the header's and an empty Outcome's, all say why while the checks block a run.
    return (
        <RunBlocker.Provider value={blocker}>
            <ProjectHub
                id={id}
                place="overview"
                title={a?.name ?? "…"}
                subtitle={
                    a && (
                        <>
                            <span>{a.summary}</span> <Badge tone={s!.tone}>{s!.label}</Badge>
                        </>
                    )
                }
                actions={a && a.status !== "running" ? <RunAgentLink projectId={id} href={routes.newProject({ project: id, agent: agentId })}>Run</RunAgentLink> : undefined}
                sections={sections}
                current={runId ? "runs" : tab}
                hrefOf={(k) => routes.projectAgent(id, agentId, k as AgentTab)}
            />
        </RunBlocker.Provider>
    );
}

/** The agent's report, which says the results above it at length. */
function FoldedReport(props: { projectId: string; agentId: string; runId?: string }) {
    return (
        <Disclosure label="Full report, to read or download">
            <AgentReportView {...props} />
        </Disclosure>
    );
}

/**
 * The results (children) under what a person must know first about `job`, the newest run or, with `single`, the run opened: a run that failed
 * says where it stopped, why, and offers Retry (sheet 34.4, 34.5, 35.3, 35.7), one that did not start says what was missing. Under such a
 * run only results some run really has are shown, and an earlier run's say so. Test Case Generation's own screens say why its run failed.
 */
export function RunResults({ projectId, agentId, job, single, onStarted, children }: { projectId: string; agentId: string; job: Job | null; single?: boolean; onStarted?: () => void; children: ReactNode }) {
    const status = job && runStatusOf(job);
    const own = agentId === "test-generation";
    const bad = status === "failed" || status === "not-started";
    const runs = useFetch<AgentRun[]>(bad && !own ? `/projects/${projectId}/workspace/${agentId}/runs` : null);
    if (!job || !bad || (own && !(single && status === "failed"))) return <>{children}</>;
    const listed = runs.data?.find((r) => r.jobId === job.jobId);
    const preflight = preflightOf(job);
    const notice =
        status === "failed" ? (
            <RunFailed projectId={projectId} agentId={agentId} job={listed ?? job} title={single ? undefined : "The last run failed"} onStarted={onStarted} />
        ) : single && preflight ? (
            <RunPreflight result={preflight} />
        ) : (
            <Callout tone={statusWords({ status, lastRun: job }).tone} title={single ? "This run did not start" : "The last run did not start"}>
                <span data-testid="agent-failed-why">{failedWhy({ status, lastRun: job })}</span>
            </Callout>
        );
    // A list that could not be read hides nothing.
    if (own || runs.error) return <>{notice}{children}</>;
    if (!runs.data) return <>{notice}<ListSkeleton rows={2} /></>;
    const withResults = (single ? runs.data.filter((r) => r === listed) : runs.data).filter(hasResults);
    const from = withResults[0];
    return (
        <>
            {notice}
            {from && from !== listed && (
                <p className="t-secondary" style={{ margin: 0 }} data-testid="earlier-results">
                    The results below are from {withResults.length > 1 ? "earlier runs, the newest being " : ""}
                    <a href={routes.projectAgentRun(projectId, agentId, from.jobId)}>{withResults.length > 1 ? "the run" : "an earlier run"}</a> started <RelTime iso={from.createdAt} />.
                </p>
            )}
            {from && children}
        </>
    );
}

/** One run's page: the run read by its id, polled while it goes, so a failure shows the moment it ends. */
function RunResultsOf({ jobId, ...rest }: { projectId: string; agentId: string; jobId: string; onStarted?: () => void; children: ReactNode }) {
    const job = useFetch<Job>(`/test-generation/${encodeURIComponent(jobId)}`, (d) => (!d || isActive(d.status) ? 3000 : null));
    return <RunResults {...rest} job={job.data ?? null} single />;
}

/** The checks before a run, for a person who may start one: the server refuses them to anyone else (tests.generate), who would see that refusal on every visit. */
export function OwnChecks({ projectId, agentId, onResult }: { projectId: string; agentId: string; onResult: (r: PreflightResult | null) => void }) {
    return useHere(projectId).may("ai_studio.tests.generate") ? <PreflightCheck projectId={projectId} agentId={agentId} onResult={onResult} /> : null;
}

function NotShownYet({ name }: { name: string }) {
    return (
        <Callout tone="info" title="Not shown here yet">
            The {name}’s outcome comes in a later update. Its runs are listed under Runs.
        </Callout>
    );
}

/** Where this agent's schedules are: Schedules, showing this agent's only (W3 review M4). */
export function AgentSchedulesLink({ projectId, agentId }: { projectId: string; agentId: string }) {
    return (
        <p className="t-meta" data-testid="agent-schedules-link">
            <CalendarClock size={14} aria-hidden style={{ verticalAlign: "-2px", marginRight: 6 }} />
            To run this agent on a timetable, open <a href={routes.agentSchedules(projectId, agentId)}>Schedules</a>.
        </p>
    );
}

/** The default Runs tab: this agent's runs, newest first, each with what it found in one line and opening that run's page. */
function AgentRuns({ projectId, agentId }: { projectId: string; agentId: string }) {
    const runs = useFetch<AgentRun[]>(`/projects/${projectId}/workspace/${agentId}/runs`, (d) => (d?.some((j) => isActive(j.status)) ? 3000 : null));
    if (runs.loading) return <ListSkeleton rows={3} />;
    if (runs.error) return <ErrorState error={friendlyError(runs.error.message)} onRetry={() => void runs.reload()} />;
    const list = runs.data ?? [];
    if (!list.length)
        return (
            <div className="stack">
                <div className="card">
                    <EmptyState icon={History} title="No runs yet">
                        Each run of this agent is listed here.
                    </EmptyState>
                </div>
                <AgentSchedulesLink projectId={projectId} agentId={agentId} />
            </div>
        );
    // The key names each status once: "Done", not "Done 2 hours ago" and "Done 3 days ago" as two statuses.
    const key = list.map((j) => {
        const s = runStatusOf(j);
        const queued = j.status === "QUEUED";
        const done = s === "done" ? (pagesNotChecked(j.error) ? "Done, pages not checked" : "Done") : undefined;
        return { word: done ?? (s === "running" && !queued ? "Running" : statusWords({ status: s, lastRun: j }).label), text: runHelp(j, s) ?? "" };
    });
    return (
        <div className="stack">
            <p className="t-meta">
                <BadgeKey label="the run statuses" entries={key} />
            </p>
            <ul className="card divided ws-runs" data-testid="agent-runs">
                {list.map((j, i) => (
                    <li key={j.jobId} className="row section">
                        <a href={routes.projectAgentRun(projectId, agentId, j.jobId)}>Run {list.length - i}</a>
                        <RunStatus job={j} />
                        <span className="spacer" />
                        <span className="t-meta">
                            Started <RelTime iso={j.createdAt} />
                        </span>
                        {/* A run that did not start found nothing: no line of its own. */}
                        {j.headline && runStatusOf(j) !== "not-started" && (
                            <p className="ws-run-headline" data-testid="run-headline">
                                {j.headline}
                            </p>
                        )}
                        {j.reuseLine && (
                            <p className="ws-run-headline t-meta" data-testid="run-reuse-line">
                                {j.reuseLine}
                            </p>
                        )}
                    </li>
                ))}
            </ul>
            <AgentSchedulesLink projectId={projectId} agentId={agentId} />
        </div>
    );
}

/** The default What it uses part of the Settings tab: what the agent needs (the catalogue's words) and what it misses now. */
function AgentNeeds({ projectId, agentId, needs }: { projectId: string; agentId: string; needs: string[] }) {
    const agent = useFetch<AgentDetail>(`/testing-agents/${agentId}`);
    return (
        <section className="card card-pad stack-sm" data-testid="agent-setup">
            {needs.length > 0 && (
                <Callout tone="warning" title="Needs input">
                    {needs.join(" ")}
                </Callout>
            )}
            <h3 className="t-card">What it needs</h3>
            {agent.loading ? <ListSkeleton rows={2} /> : agent.error ? <ErrorState error={friendlyError(agent.error.message)} onRetry={() => void agent.reload()} /> : <ul className="ws-needs">{(agent.data?.agent.needs ?? []).map((n) => <li key={n}>{n}</li>)}</ul>}
            <p className="t-meta">
                The address and sign-in are kept in <a href={routes.projectSettings(projectId, "general")}>Settings</a>; the OpenAPI document and the requirements on the <a href={routes.requirements(projectId)}>Requirements</a> tab.
            </p>
        </section>
    );
}
