import { Check, LoaderCircle, Minus, X } from "lucide-react";
import { useState } from "react";
import type { Job } from "../api";
import { duration, plural } from "../lib/format";
import { PHASES, isActive, jobLabel, phaseText, progressPercent } from "../lib/labels";
import { Disclosure } from "./ui";
import { treePhases } from "../features/explore/explore-tree";
import { StopRun } from "../features/runs/StopDialog";
import { LiveLine } from "../features/live/LiveStatus";
import { useJobStream } from "../lib/stream";
import { variantsPhaseText } from "../features/variants/variants";
import { plainPhaseText } from "../features/authoring/authoring";
import { CreatedTests, Elapsed } from "../features/onboarding/CreatedTests";
import { ExplorerWatch } from "../features/explorer/ExplorerView";
import { PhoneProgress } from "../features/phone/PhoneProgress";
import { isPhoneJob, isPhoneOnly, phoneCounts, phonePhase } from "../features/phone/phone";
import { useExecutionMode, workingOn } from "../features/runs/runs-here";
import { JobExploreTree } from "../features/explore/ExploreTree";
import { useCaseAgent } from "../features/runs/case-runs";
import { CaseStages } from "../features/runs/CaseRunDetail";
import { exploringLine } from "../features/runs/run-text";

/** A finished run in one line: "Run took 6 min: 40 pages explored, 7 tests run". Nothing is said of what it has none of. */
export function ranLine(job: Pick<Job, "status" | "error" | "cancelled" | "startedAt" | "finishedAt" | "counters">): string {
    const ms = job.startedAt && job.finishedAt ? new Date(job.finishedAt).getTime() - new Date(job.startedAt).getTime() : null;
    const time = ms === null ? "" : ms < 60_000 ? duration(ms) : `${Math.round(ms / 60_000)} min`;
    const end = job.error === "Cancelled" || job.cancelled ? "Run stopped" : job.status === "FAILED" ? "Run failed" : "Run";
    const how = !time ? (end === "Run" ? "What this run did" : end) : end === "Run" ? `Run took ${time}` : `${end} after ${time}`;
    const c = job.counters;
    const ran = c.testsValidated + c.testsFailedValidation + c.testsNeedingReview;
    const did = [c.pagesDiscovered && `${plural(c.pagesDiscovered, "page")} explored`, c.apisDiscovered && `${plural(c.apisDiscovered, "API endpoint")} found`, ran && `${plural(ran, "test")} run`].filter(Boolean);
    return did.length ? `${how}: ${did.join(", ")}` : how;
}

/** Live "what is happening" for a running analysis: a checklist, one progress bar, no jargon. Once it ends: one line, its steps folded under it. */
export function JobProgress({ job: polled, onChanged, asked }: { job: Job; onChanged?: () => void; /** What the run was started with, in one line. */ asked?: string }) {
    // Live updates when the stream is connected; the page's own polling keeps working underneath and takes over when it is not.
    const stream = useJobStream(polled.jobId, isActive(polled.status), () => onChanged?.());
    // A live snapshot may not carry what the polled one was given (what the job explores), so that is kept.
    const job = stream.live && stream.job && stream.job.jobId === polled.jobId ? { ...stream.job, targets: stream.job.targets ?? polled.targets } : polled;
    // A run of a Test Case Generation project (always plan-only) has three stages named for what they do, and no list of pages or test
    // ideas of its own: the project's tree is the one list (founder 2026-11-19, P3, P5.3).
    const caseAgent = useCaseAgent(polled.planOnly ? polled.projectId : null) === true;
    const pct = progressPercent(job);
    const label = jobLabel({ ...job, caseAgent });
    // Validation-only runs skip every earlier phase; hide them rather than listing five "skipped".
    const quick = job.mode === "plain" || job.mode === "agent" || job.mode === "validate" || job.mode === "variants" || job.mode === "environment" || job.mode === "verify";
    // An exploration that stops at a plan has no generation or run phase: listing them would only suggest it is about to run tests.
    // A Localization run's own steps: find the pages, check each in each language (explore-tree.ts treePhases).
    const l10n = job.agentId === "localization" && !quick;
    const phases = job.planOnly ? PHASES.slice(0, 3) : l10n ? treePhases(job) : quick ? PHASES.filter((p) => job.progress[p] !== "skipped") : PHASES;
    const creating = Boolean(job.fromPlan);
    // When the Explorer view is open it carries the Stop control itself (the same one), so it is not offered twice.
    const [explorerOpen, setExplorerOpen] = useState(false);
    // The live list of tests belongs to an exploration that creates tests (not to a plan, a re-run or a test built from a description).
    const makesTests = !quick && !job.planOnly && !l10n;
    // An exploration of an Android app says so in its title and steps; the picture, counters and skipped list follow the app, not the page.
    const phoneJob = isPhoneJob(job) && (job.mode === undefined || job.mode === "generate");
    const phoneAlone = phoneJob && isPhoneOnly(job);
    const screens = phoneCounts(job, undefined).screens;
    // Runners mode: an exploration, a described test and an agent run work on the runner of the person who started them, which the job
    // names once it is handed out.
    const explores = job.mode === undefined || job.mode === "generate" || job.mode === "plain" || job.mode === "agent";
    // A web or API exploration (a plan, or tests made from one) shows its progress as a tree: stages, pages, test ideas, tests (features/explore).
    const treeFits = (job.mode === undefined || job.mode === "generate") && !phoneJob && isActive(job.status);
    const onRunner = useExecutionMode() === "runners" && explores && isActive(job.status) ? workingOn(job.mode, job.ranOn?.kind === "agent" ? job.ranOn.name : undefined) : null;

    // A step skipped because an earlier one failed was needed: the run never got to it.
    const skipped = PHASES.some((p) => job.progress[p] === "failed") ? "not reached" : "not needed";
    const steps = caseAgent ? (
        <CaseStages job={job} />
    ) : treeFits ? (
        <JobExploreTree job={job} active stream={stream} stageText={(p, state) => phaseText(p, state, job.counters, job.agentId)} />
    ) : (
        <ol className="steps">
            {phases.map((p) => {
                const state = job.progress[p];
                const t = (phoneAlone ? phonePhase(p, state, screens) : null) ?? (job.mode === "plain" ? plainPhaseText(p, state) : job.mode === "variants" && p === "validation" ? variantsPhaseText(state, job.counters) : phaseText(p, state, job.counters, job.agentId));
                return (
                    <li key={p} className={`step ${state}`}>
                        <span className="mark" aria-hidden>
                            {state === "done" ? <Check size={14} /> : state === "running" ? <LoaderCircle size={14} className="spin" /> : state === "failed" ? <X size={14} /> : state === "skipped" ? <Minus size={14} /> : null}
                        </span>
                        <span className="what">
                            <span className="name">{state === "skipped" ? `${t.title.replace(/…$/, "")} (${skipped})` : t.title}</span>
                            {t.detail && state !== "skipped" && <span className="t-meta" style={{ display: "block" }}>{t.detail}</span>}
                            <span className="sr-only">{state}</span>
                        </span>
                    </li>
                );
            })}
        </ol>
    );
    const started = asked && (
        <p className="t-meta" style={{ margin: 0, overflowWrap: "anywhere" }} data-testid="run-asked">
            Started with: {asked}
        </p>
    );

    if (!isActive(job.status))
        return (
            <section aria-label="What this run did">
                <Disclosure label={ranLine(job)}>
                    <div className="stack">
                        {started}
                        {steps}
                        <ExplorerWatch job={job} onPanel={setExplorerOpen} />
                        {phoneJob && <PhoneProgress key={job.jobId} job={job} />}
                    </div>
                </Disclosure>
            </section>
        );

    return (
        <section className="card card-pad stack">
            <div className="row">
                <div className="stack-sm" style={{ gap: 2, flex: 1, minWidth: 0 }}>
                    <h2 className="t-section">{caseAgent ? "Exploring the application" : creating ? "Creating your tests" : phoneAlone ? "Exploring your phone app" : job.mode === "agent" ? "The AI agent is working" : job.mode === "plain" ? "Building your test" : job.mode === "environment" ? `Running your tests on ${job.environment ?? "an environment"}` : job.mode === "variants" ? "Checking other browsers and screen sizes" : job.mode === "validate" ? "Running your tests" : job.mode === "verify" ? "Verifying findings" : "Exploring your application"}</h2>
                    <p className="t-secondary">{caseAgent ? "We’re exploring the application, adding to its tree and writing test cases. Nothing is run. You can leave this page." : creating ? "We’re writing the test cases you chose and running the checks. The test cases are not run: you run them when you choose. You can leave this page." : job.mode === "agent" ? "Follow it, approve what it asks and stop it from Agent runs. You can leave this page." : job.planOnly ? (phoneAlone ? "The AI is using the app on a phone or emulator and planning tests. Nothing is created yet. You can leave this page." : "We’re looking at the application and planning tests. Nothing is created yet. You can leave this page.") : job.mode === "plain" ? "We’re doing what you described in a real browser, then running the finished test. This usually takes a minute or two." : job.mode === "environment" ? "We’re running your tests against that environment’s address. Your tests’ main results won’t change." : job.mode === "variants" ? "We’re repeating your validated web tests on the browsers and screen sizes you chose." : job.mode === "validate" ? "We’re running the tests again." : job.mode === "verify" ? "We’re running each new finding’s test again to see whether it reproduces." : exploringLine(job.byRules)}</p>
                </div>
                <span className="t-meta" data-testid="elapsed">
                    <Elapsed since={job.startedAt ?? job.createdAt} />
                </span>
            </div>

            <div>
                <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={label.label}>
                    <span style={{ width: `${pct}%` }} />
                </div>
            </div>

            {onRunner && (
                <p className="t-secondary" data-testid="exploring-on">
                    {onRunner}. The browser runs on that computer; the AI works from the platform.
                </p>
            )}

            <LiveLine state={stream.state} latest={stream.latest} queued={job.status === "QUEUED"} />

            {started}
            {steps}

            <ExplorerWatch job={job} onPanel={setExplorerOpen} />

            {phoneJob && <PhoneProgress key={job.jobId} job={job} />}

            {makesTests && <CreatedTests projectId={job.projectId} jobId={job.jobId} />}

            {!explorerOpen && (
                <div>
                    {/* Asks first, says what is kept, and then stops (see features/runs/StopDialog.tsx). */}
                    <StopRun job={{ jobId: job.jobId, projectId: job.projectId, mode: job.mode, planOnly: job.planOnly, caseAgent, agentId: job.agentId }} onRequested={() => onChanged?.()} />
                </div>
            )}
        </section>
    );
}
