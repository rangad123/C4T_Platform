import { ArrowLeft, ChevronRight, History } from "lucide-react";
import { useEffect } from "react";
import { projectShape, type ProjectDetail } from "../../api";
import { usePage } from "../../components/Shell";
import { TechnicalDetails } from "../../components/TechnicalDetails";
import { Badge, Callout, EmptyState, ErrorState, ListSkeleton, PageHeader } from "../../components/ui";
import { duration, plural, relativeTime } from "../../lib/format";
import { friendlyJobErrors, friendlyError, isActive, nothingRan, phaseText } from "../../lib/labels";
import { useDocumentTitle, useFetch } from "../../lib/hooks";
import { go, routes } from "../../lib/router";
import { ProjectTabs } from "../../pages/ProjectOverview";
import { browserSentence } from "../runners/runners";
import { versionHref } from "../review/review";
import { RunMenu } from "./RunMenu";
import { ContinueExploring, continueNote } from "../explore/ContinueExploring";
import { JobExploreTree } from "../explore/ExploreTree";
import { ExplorerKnowledge } from "../explore/ExplorerKnowledge";
import { RunStrip } from "./RunStrip";
import { RunTestList } from "./RunStrip";
import { followsRunner, liveCounts, LiveRunPanel, useIsMine, useLiveRun } from "./LiveRun";
import { StopRun } from "./StopDialog";
import { RunCoverage, useCoverage } from "./ObjectivesPanel";
import { CandidateFindings } from "./CandidateFindings";
import { Elapsed, RelTime } from "./RunTime";
import { exploredWhat } from "./run-text";
import { announceRunsChanged, ranSentence, runTitle, startedByText, STATE_WORD, stoppedLine, useRunAnswer, whereOf, type RunState } from "./runs";
import { BadgeKey, keyEntries } from "../../components/Tooltip";
import { RUN_TEST_STATE } from "../../lib/help";
import { useCaseAgent } from "./case-runs";
import { RunPreflight } from "../agent-workspace/Preflight";
import { isPreflightBlocked } from "../../../../src/engine/preflight/types.js";

const RUN_STATES: RunState[] = ["passed", "finding", "failed", "running", "waiting", "not_run"];
import "./runs.css";

/**
 * One run opened. A Test Case Generation run lives on that agent's page now (Agent Workspace): its old address goes there, where it shows
 * what it added to the tree (CaseRunDetail.tsx, founder 2026-11-19). Every other run, another agent's too, is this page.
 */
export function RunDetail({ id, jobId }: { id: string; jobId: string }) {
    const caseAgent = useCaseAgent(id);
    const caseRuns = useFetch<Array<{ jobId: string }>>(caseAgent ? `/projects/${id}/workspace/test-generation/runs` : null);
    const moved = Boolean(caseRuns.data?.some((j) => j.jobId === jobId));
    useEffect(() => {
        if (moved) location.replace(routes.projectAgentRun(id, "test-generation", jobId));
    }, [moved, id, jobId]);
    if (caseAgent === undefined || caseRuns.loading || moved) return <ListSkeleton rows={5} />;
    return <TestRunDetail id={id} jobId={jobId} />;
}

/** One run opened: what ran, where, when, how long and who started it; every test with failures first; what changed since the last run; and ways to run again. */
function TestRunDetail({ id, jobId }: { id: string; jobId: string }) {
    const project = useFetch<ProjectDetail>(`/projects/${id}`);
    const run = useRunAnswer(id, jobId, true);
    const name = project.data?.name;
    const a = run.data;
    // A run on a runner: its phase, steps, screenshots and log, rebuilt from the run's stored events (so a refresh loses nothing).
    const runner = useLiveRun(jobId, followsRunner(a?.job), Boolean(a?.active), run.stream);
    const mine = useIsMine(a?.job ?? {});
    // Exploring by objectives (an AI agent project's exploration): its finished record, once the run is over.
    const explored = a !== undefined && (a.job.mode === "generate" || a.job.mode === undefined) && !a.job.planOnly;
    const coverage = useCoverage(id, jobId, explored && !a.active);
    const explores = explored && projectShape(project.data).testingModes.includes("agent");
    // Stop only for a person who may run tests here (the server refuses anyone else); a viewer sees the run without it.
    const canStop = project.data !== undefined && (!project.data.access || project.data.access.permissions.includes("ai_studio.tests.run"));
    useDocumentTitle(a ? `${runTitle(a.job)} · ${name ?? "Runs"}` : "Run");
    usePage({ crumbs: [{ label: "Projects", href: routes.home }, { label: name ?? "…", href: routes.project(id) }, { label: "Runs", href: routes.runs(id) }, { label: "Run" }], nav: "projects" });

    if (run.loading) return <ListSkeleton rows={5} />;
    if (run.error || !a) {
        return (
            <div className="stack">
                <ErrorState error={friendlyError(run.error?.message ?? "Run not found")} onRetry={run.reload} />
                <a className="run-back" href={routes.runs(id)}>
                    <ArrowLeft size={16} aria-hidden /> All runs
                </a>
            </div>
        );
    }

    const job = a.job;
    const c = a.counts;
    const active = a.active;
    const ms = job.startedAt && job.finishedAt ? new Date(job.finishedAt).getTime() - new Date(job.startedAt).getTime() : null;
    const exploration = job.mode === "generate" || job.mode === undefined;
    // A verification (Check the fix, or a run's findings checked): it says what it did and how it went; its tests are not run as a run's are.
    const verify = a.verification;
    const failing = a.tests.filter((t) => t.state === "failed");
    const problems = job.status === "FAILED" || job.status === "PARTIALLY_COMPLETED" ? friendlyJobErrors(job.error) : [];
    // On a runner the results are stored when it sends them all; until then its own report is the count.
    const liveSoFar = followsRunner(job) && runner.live.detailed;
    // The checks before the run found something missing (preflight): nothing ran, which is not a failed run of anything.
    const notStarted = isPreflightBlocked(job.error);
    const sameEnvironment = job.mode === "environment" && job.environment ? { environment: job.environment } : {};

    return (
        <>
            <PageHeader
                title={runTitle(job)}
                subtitle={
                    <>
                        {active ? <Badge tone="info">Running</Badge> : job.cancelled ? <Badge tone="neutral">Stopped</Badge> : nothingRan(job) ? <Badge tone="neutral">Nothing ran</Badge> : notStarted ? <Badge tone={job.progress.preflight?.blockedBy === "user" ? "warning" : "danger"}>Did not start</Badge> : job.status === "FAILED" ? <Badge tone="danger">Did not finish</Badge> : c.failed + c.findings > 0 ? <Badge tone="warning">Finished, with problems</Badge> : <Badge tone="success">Finished</Badge>}
                        <span>{relativeTime(job.startedAt ?? job.createdAt)}</span>
                    </>
                }
                actions={active && canStop ? <StopRun job={{ jobId, projectId: id, mode: job.mode }} size="md" onRequested={announceRunsChanged} /> : undefined}
            />
            <ProjectTabs id={id} active="runs" count={project.data?.test_count} />

            <div className="stack">
                <RunStrip projectId={id} exceptJobId={jobId} />
                <a className="run-back" href={routes.runs(id)}>
                    <ArrowLeft size={16} aria-hidden /> All runs
                </a>

                <section className="card card-pad stack-sm" aria-label="About this run">
                    <dl className="run-facts">
                        <dt>What ran</dt>
                        <dd>{verify ? verify.what : exploration ? exploredWhat(job.byRules, c.planned) : job.mode === "agent" ? "An agent run" : job.mode === "plain" ? "A test built from a description" : job.mode === "variants" ? `${plural(c.planned, "test")} on other browsers and screen sizes` : `${plural(c.planned, "test")}${job.environment ? ` against ${job.environment}` : ""}`}</dd>
                        <dt>Where</dt>
                        <dd>
                            {whereOf(job) === "this server" ? (
                                "On this server"
                            ) : mine ? (
                                <>
                                    <a href={routes.yourRunner} data-testid="run-live-runner">
                                        On {whereOf(job)}
                                        <ChevronRight size={14} aria-hidden />
                                    </a>{" "}
                                    <Badge tone="brand">Your computer</Badge>
                                </>
                            ) : (
                                `On ${whereOf(job)}`
                            )}
                        </dd>
                        {job.ranOn?.kind === "agent" && job.ranOn.browser && (
                            <>
                                <dt>Browser</dt>
                                <dd data-testid="run-browser">Ran in {browserSentence(job.ranOn.browser, job.ranOn.name)}.</dd>
                            </>
                        )}
                        <dt>When</dt>
                        <dd>
                            <RelTime iso={job.startedAt ?? job.createdAt} />
                        </dd>
                        <dt>How long</dt>
                        <dd data-testid="run-duration">{ms !== null ? duration(ms) : active && job.startedAt ? <Elapsed since={job.startedAt} hidden={false} /> : active ? "Not started yet" : "Not known"}</dd>
                        <dt>Started by</dt>
                        <dd>{startedByText(a.startedBy)}</dd>
                    </dl>
                    <p className="run-summary" data-testid="run-summary">
                        {verify ? (verify.result ?? (active ? "Checking now. The result shows here when it ends." : "It ended without a result: see below.")) : active && liveSoFar ? `So far: ${liveCounts(runner.live)}.` : active ? `${c.ran} of ${plural(c.planned, "test")} have a result so far.` : job.cancelled ? `${stoppedLine({ ran: job.cancelled.ran, planned: job.cancelled.planned })}. ${job.cancelled.note}` : ranSentence(c)}
                    </p>
                    {job.counters.variantChecks ? (
                        <p className="t-secondary">
                            Also checked on other browsers and screen sizes: {plural(job.counters.variantChecks, "check")}, {job.counters.variantFailures ?? 0} failed.
                        </p>
                    ) : null}
                    {job.counters.strengthChecked ? (
                        <p className="t-secondary" data-testid="run-strength">
                            Test strength: {plural(job.counters.strengthChecked, "test")} replayed with deliberate faults caught {job.counters.faultsCaught ?? 0} of {job.counters.faultsInjected ?? 0}
                            {job.counters.testsStrengthened ? `; ${plural(job.counters.testsStrengthened, "test")} given a stronger check` : ""}.
                        </p>
                    ) : null}
                    {!active && !exploration && !verify && (
                        <div className="row">
                            {failing.length > 0 && <RunMenu projectId={id} scope="fixed" label={`Run failing tests again (${failing.length})`} fixed={{ ids: failing.map((t) => t.id), description: `The ${plural(failing.length, "failing test")} of this run.`, ...sameEnvironment }} variant="primary" />}
                            <RunMenu projectId={id} scope="fixed" label="Run these tests again" fixed={{ ids: a.tests.map((t) => t.id), description: `The ${plural(a.tests.length, "test")} of this run.`, ...sameEnvironment }} variant={failing.length ? "secondary" : "primary"} />
                        </div>
                    )}
                    {!active && exploration && job.canContinue && (
                        <>
                            <p className="t-secondary">{continueNote(job)}</p>
                            <ContinueExploring job={job} projectId={id} size="md" onStarted={() => go(routes.project(id))} />
                        </>
                    )}
                    {!active && exploration && c.planned > 0 && (
                        <div className="row">
                            <RunMenu projectId={id} scope="fixed" label="Run these tests" fixed={{ ids: a.tests.map((t) => t.id), description: `The ${plural(a.tests.length, "test")} this exploration created.` }} />
                        </div>
                    )}
                </section>

                {/* The checks its start made (preflight): open when something was not ready. */}
                <RunPreflight result={job.progress.preflight} />

                {/* An exploration: its stages, pages, test ideas and tests as a tree (features/explore). Phone explorations keep their own view. A run that did not start has none. */}
                {exploration && !notStarted && !(job.targets?.includes("mobile") ?? false) && (
                    <section className="card card-pad stack-sm" aria-labelledby="run-tree-h" data-testid="run-explore-tree">
                        <h2 className="t-section" id="run-tree-h">
                            Progress
                        </h2>
                        <JobExploreTree job={job} active={active} stream={run.stream} tests={a.tests} stageText={(p, state) => phaseText(p, state, job.counters)} />
                    </section>
                )}

                {/* What it found and what it reused from the last exploration, and why (sheet #8). */}
                {exploration && !(job.targets?.includes("mobile") ?? false) && <ExplorerKnowledge projectId={id} jobId={job.jobId} active={active} />}

                {followsRunner(job) && <LiveRunPanel projectId={id} job={job} active={active} live={runner.live} loaded={runner.loaded} planned={c.planned} answer={a} objectives={explored ? { explores, canStop, ...(coverage.data ? { coverage: coverage.data } : {}) } : undefined} />}

                {explored && !active && <CandidateFindings projectId={id} jobId={jobId} byRules={job.byRules} explores={explores} />}

                {explored && !active && <RunCoverage coverage={coverage} />}

                {!job.cancelled && problems.map((e) => (
                    <Callout key={e.title + e.body} tone={nothingRan(job) ? "info" : job.status === "FAILED" ? "danger" : "warning"} title={e.title}>
                        {e.body}
                    </Callout>
                ))}

                {a.heldBack.length > 0 && (
                    <section className="card card-pad stack-sm" aria-labelledby="run-held" data-testid="run-held-back">
                        <h2 className="t-section" id="run-held">
                            Waiting for approval ({a.heldBack.length})
                        </h2>
                        <p className="t-secondary">{a.heldBack.length === 1 ? "This test was left out of the run" : "These tests were left out of the run"}: only approved versions run. A Project Admin reviews a draft and approves it.</p>
                        <ul className="run-changes">
                            {a.heldBack.map((t) => (
                                <li key={t.id}>
                                    <a href={t.version !== null ? versionHref(id, t.id, t.version) : routes.scripts(id, "review")}>Review {t.testId}</a>
                                    <span className="t-meta"> {t.title}</span>
                                    {t.reason && <span className="t-meta run-held-why" data-testid="run-held-reason"> {t.reason}</span>}
                                </li>
                            ))}
                        </ul>
                    </section>
                )}

                {a.changes && (a.changes.newlyFailing.length > 0 || a.changes.newlyPassing.length > 0) && (
                    <section className="card card-pad stack-sm" aria-labelledby="run-changed">
                        <h2 className="t-section" id="run-changed">
                            Changed since the last run
                        </h2>
                        <p className="t-meta">Compared with each test’s earlier result, from {relativeTime(a.changes.comparedWith.at)}.</p>
                        {a.changes.newlyFailing.length > 0 && (
                            <div>
                                <h3 className="t-card">Newly failing ({a.changes.newlyFailing.length})</h3>
                                <ul className="run-changes">
                                    {a.changes.newlyFailing.map((t) => (
                                        <li key={t.id}>
                                            <a href={routes.test(t.id)}>{t.title}</a>
                                            {t.reason && <span className="t-meta"> {t.reason}</span>}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                        {a.changes.newlyPassing.length > 0 && (
                            <div>
                                <h3 className="t-card">Newly passing ({a.changes.newlyPassing.length})</h3>
                                <ul className="run-changes">
                                    {a.changes.newlyPassing.map((t) => (
                                        <li key={t.id}>
                                            <a href={routes.test(t.id)}>{t.title}</a>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </section>
                )}
                {a.changes && a.changes.newlyFailing.length === 0 && a.changes.newlyPassing.length === 0 && !active && <p className="t-secondary">No test changed its result since the last run.</p>}

                {!verify && <section className="card" aria-labelledby="run-tests-h" data-tour="run-tests">
                    <div className="run-tests-head row">
                        <h2 className="t-section" id="run-tests-h">
                            {exploration ? "Tests created" : "Tests in this run"}
                        </h2>
                        <BadgeKey label="the results in this list" entries={keyEntries(RUN_STATES, a.tests.map((t) => t.state as RunState), (s) => STATE_WORD[s], (s) => RUN_TEST_STATE[s])} />
                    </div>
                    {a.tests.length === 0 ? (
                        <EmptyState icon={History} title={active ? "Nothing to show yet" : "No tests in this run"}>
                            {active ? "The tests appear here as they are created or run." : exploration ? "This exploration did not create any tests." : "This run did not include any test."}
                        </EmptyState>
                    ) : (
                        <div className="run-tests-wrap">
                            <RunTestList tests={a.tests} live={followsRunner(job) ? runner.live : undefined} />
                        </div>
                    )}
                </section>}

                <div className="card" style={{ padding: "0 20px" }}>
                    <TechnicalDetails job={job} />
                </div>
            </div>
            {isActive(job.status) && <p className="sr-only" role="status">This run is still going.</p>}
        </>
    );
}
