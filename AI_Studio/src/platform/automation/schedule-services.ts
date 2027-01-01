import { fireDueSecuritySchedules } from "../../security/schedules.js";
import { assessmentLoopOf } from "../../security/routes/assessments.js";
import { writeDesignationDraft } from "../../security/cross-account-store.js";
import { hasCurrentAuthorization } from "../../security/authorization-gate.js";
import { jobLlm, type RunnerDeps } from "../runs/job-runner.js";
import type { Platform } from "../bootstrap.js";
import { AlertService, AlertStore, isAlertable, type DeliveryOptions } from "../alerts/channels.js";
import { serverSmtp } from "../alerts/email.js";
import { L10N_SEVERITY, newProblems } from "../agent-outcomes/localization.js";
import { noteCaseRunFinished } from "../cases/outcome.js";
import { apiChanges } from "../quality/drift-store.js";
import { QuarantineStore } from "../quality/quarantine-store.js";
import type { JobRow } from "../repo.js";
import { runScheduledRetention } from "../retention/runner.js";
import { getRunbookServices } from "./runbook-runner.js";
import { AiLimitSkip, isRunbookStart, Scheduler, startScheduledJob, type RunbookStart } from "./scheduler.js";
import { aiSkipReason, usageStoreFor } from "../ai/usage-store.js";
import { resolveAiFor } from "../ai/config.js";
import { ScheduleStore, type Schedule } from "./schedule-store.js";
import { SecretBox } from "../secrets/secrets.js";
import { findEnvironment } from "../environments/store.js";
import { saveRunSummary, summarizeJob, type RunSummary } from "../quality/trends.js";
import { getAgentServices } from "../runners/agent-services.js";
import { groupAfterJob, verifyAfterJob } from "../findings/verify-service.js";
import { noteUncheckedFixes, reopenReturned } from "../findings/regression-service.js";
import { postRunFeedback } from "../code-host/feedback.js";
import type { CandidateFindingRecord } from "../findings/candidate-finding-store.js";
import { getTriggerServices, REPLACED_BY_NEWER } from "./trigger-services.js";
import { assertC4tOwnerMayRun } from "../auth/c4t-service.js";
import { refuseUnlessRunsStart, startSuiteForSchedule } from "../runs/suite-run.js";

export interface ScheduleServiceOptions {
    clock?: () => number;
    delivery?: DeliveryOptions;
    startRun?: (s: Schedule) => Promise<JobRow | RunbookStart>;
    /** Builds the model the verification after a job uses (RunnerDeps.makeLlm). Tests hand in a scripted double; production leaves it unset. */
    makeLlm?: RunnerDeps["makeLlm"];
}

/** The schedules feature wired to one platform: shared by the API routes, the scheduler and the worker hook. */
export interface ScheduleServices {
    store: ScheduleStore;
    alertStore: AlertStore;
    alerts: AlertService;
    scheduler: Scheduler;
    /** Pass to the worker (RunnerDeps.onJobFinished): records the run summary and sends alerts. Never throws. */
    onJobFinished: (job: JobRow) => Promise<void>;
    /** Pass to the worker (RunnerDeps.handOverCrossAccount): a run's cross-account evidence kept as a draft in Security, never applied. */
    handOverCrossAccount: NonNullable<RunnerDeps["handOverCrossAccount"]>;
    /** Pass to the worker (RunnerDeps.hasCurrentAuthorization): the risky-checks gate's "authorization" value. */
    hasCurrentAuthorization: NonNullable<RunnerDeps["hasCurrentAuthorization"]>;
    /**
     * Start a schedule's job now, whether or not it is due. Throws OverlapError / Error with a plain message. `startedBy` (a "Run now" from a
     * request: the clicker's user id, or null for a key) becomes the run's owner instead of the schedule's maker.
     */
    runNow: (scheduleId: string, startedBy?: string | null) => Promise<JobRow | RunbookStart>;
    /** Wait for alert deliveries still in flight (shutdown, tests). */
    flush: () => Promise<void>;
}

const cache = new WeakMap<Platform, ScheduleServices>();

/** One set of services per platform object; the first caller may inject a clock/delivery settings (tests). */
export function getScheduleServices(p: Platform, opts: ScheduleServiceOptions = {}): ScheduleServices {
    const hit = cache.get(p);
    if (hit) return hit;

    const store = new ScheduleStore(p.db, opts.clock);
    const alertStore = new AlertStore(p.db, new SecretBox(p.config.dataDir, p.config.SECRET_KEY), () => serverSmtp(p.config));
    const alerts = new AlertService({ store: alertStore, config: p.config, delivery: opts.delivery });
    const startPlain = opts.startRun ?? ((s: Schedule) => startScheduledJob(p.repo, s));
    // An analysis needs the AI model: when the month's AI limit is already used up it is skipped with a reason instead of creating a job that cannot run.
    const plainStart = async (s: Schedule): Promise<JobRow | RunbookStart> => {
        if (s.kind === "generate") {
            // Whose key the job will use decides which monthly caps apply (capsFor): a personal key is not held to Crowd4Test's.
            const { billing } = await resolveAiFor(p, s.createdBy, s.projectId);
            const why = aiSkipReason(usageStoreFor(p.db, p.config, opts.clock), s.projectId, billing);
            if (why) throw new AiLimitSkip(why);
        }
        return startPlain(s);
    };
    // A schedule linked to a runbook starts a run of it (see runbook-runner.ts); one that points at a suite runs the suite (suite-run.ts);
    // every other schedule starts its plain job.
    // Nothing starts that nothing would pick up (a plain 409 for "Run now", a recorded error for the tick): in both modes, before a job is made.
    const startRun = async (s: Schedule): Promise<JobRow | RunbookStart> => {
        refuseUnlessRunsStart(p);
        return (await getRunbookServices(p).startForSchedule(s)) ?? (await startSuiteForSchedule(p, s)) ?? plainStart(s);
    };
    // The daily retention pass (old evidence files) rides on the scheduler's tick; it only acts on projects that switched retention on.
    // A due schedule runs in its maker's name with nobody signed in: a Crowd4Test maker is asked about first (c4t-service.ts).
    const startDue = async (s: Schedule) => (await assertC4tOwnerMayRun(p, s.createdBy), startRun(s));
    const scheduler = new Scheduler({ store, repo: p.repo, startRun: startDue, clock: opts.clock, tickMs: p.config.SCHEDULER_TICK_MS, onTick: (now) => {
        void new QuarantineStore(p.db, () => now).sweep(now);
        void getAgentServices(p).maintain().catch((err) => console.error("[agents] housekeeping failed:", err));
        // Scheduled passive security assessments ride on the same tick (security/schedules.ts).
        void fireDueSecuritySchedules(p, now, () => assessmentLoopOf(p.db)?.poke()).catch((err) => console.error("[security] schedules failed:", err));
    }, afterPass: (nowMs) => runScheduledRetention(p, nowMs) });

    // Deliveries run in the background: a receiver that is down must not hold up the worker's next job.
    const inFlight = new Set<Promise<unknown>>();
    const track = (promise: Promise<unknown>) => {
        const wrapped = promise.catch((err) => console.error("[alerts] delivery failed:", err)).finally(() => inFlight.delete(wrapped));
        inFlight.add(wrapped);
    };

    const notify = (summary: RunSummary, environment?: string) => {
        const project = p.repo.getProject(summary.projectId);
        if (!project) return;
        // "Shop (staging)"; flaky detection is the main run's only, so an environment run raises no "flaky".
        const url = environment ? findEnvironment(p.db, project.id, environment)?.baseUrl : p.repo.getLatestApplicationPublic(summary.projectId)?.url;
        const s = environment ? { ...summary, diff: { ...summary.diff, flakyPasses: [] } } : summary;
        track(alerts.notifyRun(alerts.subject({ id: project.id, name: environment ? `${project.name} (${environment})` : project.name, url: (url as string | undefined) ?? null }), s, environment));
    };

    // The channels that chose the notice hear that a fixed bug came back (alerts.ts notifyEvent masks the texts).
    const notifyReopened = (f: CandidateFindingRecord) => {
        const project = p.repo.getProject(f.projectId);
        if (!project) return;
        const title = (f.testId ? p.repo.getTest(f.testId)?.title : undefined) ?? f.finding.expected.text;
        track(alerts.notifyEvent(alerts.subject({ id: project.id, name: project.name, url: null }), { event: "finding_reopened", summary: `The fixed finding “${title}” came back: its test failed again.`, items: [{ title, reason: f.finding.observed }] }));
    };

    const notifyNewFindings = async (job: JobRow) => {
        const project = p.repo.getProject(job.projectId);
        if (!project) return;
        const runs = p.repo.listJobs(job.projectId).filter((j) => j.options.localizationChecks); // newest first
        const found = await newProblems(p, job, runs.slice(runs.findIndex((j) => j.id === job.id) + 1));
        await alerts.notifyNewFindings(alerts.subject({ id: project.id, name: project.name, url: (p.repo.getLatestApplicationPublic(job.projectId)?.url as string | undefined) ?? null }), job.id, found.map((f) => ({ title: f.title, severity: L10N_SEVERITY[f.severity] })));
    };

    const services: ScheduleServices = {
        store,
        alertStore,
        alerts,
        scheduler,
        handOverCrossAccount: (input) => writeDesignationDraft(p.db, input),
        hasCurrentAuthorization: (projectId, appUrl) => hasCurrentAuthorization(p.db, projectId, appUrl),
        async onJobFinished(job) {
            // A Test Case Generation run ends by saying how many test cases it wrote (cases/outcome.ts; never throws).
            await noteCaseRunFinished(p, job);
            // A deploy trigger may have asked to be told how its run ended (cancelled runs included); runs in the background like alerts.
            track(getTriggerServices(p, { clock: opts.clock, delivery: opts.delivery }).onJobFinished(job));
            // A fix check that ended before it checked a finding says so on that finding (regression-service.ts).
            if (job.options.fixCheck) track(noteUncheckedFixes(p, job));
            // Phase 5 V1: the run's new findings get a verification job, kept apart from the project's next run; never throws into the worker.
            // Phase 6 X1: a Fixed finding whose test fails again is reopened first, so the verification that follows checks it again.
            track(
                (async () => {
                    for (const f of await reopenReturned(p, job)) notifyReopened(f);
                    if (!p.config.VERIFY_FINDINGS) return void (await groupAfterJob(p, job));
                    // The project's model, as a verification job on a runner gets it (job-runner.ts): the AI explanation and the model root cause.
                    // Its usage rows are the job's; no meter.finish(), which would add a second call summary to a job that has ended.
                    const { ai, llm } = await jobLlm({ repo: p.repo, config: p.config, ...(opts.makeLlm ? { makeLlm: opts.makeLlm } : {}) }, job, () => undefined);
                    await verifyAfterJob(p, job, ai.blocked ? {} : { llm });
                })(),
            );
            try {
                // A cancelled job, or a deploy a newer one replaced before it started, says nothing about the application.
                if (job.error === "Cancelled" || job.error?.startsWith(REPLACED_BY_NEWER)) return;
                // A browser-compatibility check re-runs already-validated tests on other browsers; it is not a
                // run of the suite, so it must not count in trends or raise regression alerts.
                if ((job.options.mode as string | undefined) === "variants") return;
                // Likewise a run against a named environment: its results are kept per environment, and trends, flaky detection and
                // regression alerts describe the project's main run only. A scheduled one still alerts when it fails.
                if ((job.options.mode as string | undefined) === "environment") {
                    if (job.options.trigger === "schedule") notify(summarizeJob(p.repo, job, "low"), job.options.environment);
                    return;
                }
                // Building one test from a description adds a test; it is not a run of the suite either.
                if ((job.options.mode as string | undefined) === "plain") return;
                // An agent run has its own result (agent-run.ts); it is not a run of the suite.
                if ((job.options.mode as string | undefined) === "agent") return;
                // A verification of a run's findings (findings/verify-service.ts) re-runs that run's failures; it is not a run of the suite.
                if (job.options.mode === "verify") return;
                // An exploration that stopped at a plan created and ran nothing: there is no run to count.
                if (job.options.planOnly) return;
                const summary = summarizeJob(p.repo, job, "low");
                saveRunSummary(p.db, summary);
                if (isAlertable(summary)) notify(summary);
                // A Localization run makes no test, so its findings are in no summary; one that failed already sent its alert.
                if (summary.trigger === "schedule" && !summary.total && !summary.jobError && job.options.localizationChecks) track(notifyNewFindings(job));
                // A deploy trigger's run of a pull request's head commit: its verdict goes back to that pull request (code-host/feedback.ts).
                track(postRunFeedback(p, job, summary));
            } catch (err) {
                console.error(`[job ${job.id.slice(0, 8)}] could not record the run summary:`, err);
            }
            // The live API may have changed shape since the previous run; a failure here never touches the job.
            try {
                const changes = apiChanges(p.db, job.projectId, { to: job.id });
                const project = p.repo.getProject(job.projectId);
                if (changes?.from && changes.to && project) {
                    const app = p.repo.getLatestApplicationPublic(job.projectId);
                    track(alerts.notifyApiDrift(alerts.subject({ id: project.id, name: project.name, url: (app?.url as string | undefined) ?? null }), { from: changes.from, to: changes.to, breaking: changes.breaking, nonBreakingCount: changes.nonBreaking.length }));
                }
            } catch (err) {
                console.error(`[job ${job.id.slice(0, 8)}] could not check the API for changes:`, err);
            }
        },
        async runNow(scheduleId, startedBy) {
            const s = store.get(scheduleId);
            if (!s) throw new Error("Schedule not found");
            const job = await startRun(startedBy === undefined ? s : { ...s, createdBy: startedBy });
            const at = new Date((opts.clock ?? Date.now)()).toISOString();
            if (isRunbookStart(job)) store.recordRun(scheduleId, { outcome: "started", note: `Started the runbook “${job.runbookName}”`, at });
            else store.recordRun(scheduleId, { outcome: "started", jobId: job.id, at });
            return job;
        },
        async flush() {
            while (inFlight.size) await Promise.allSettled([...inFlight]);
        },
    };
    cache.set(p, services);
    // A job ended outside its run (a stop while queued, the queue limit, a give-up) gets the same hook as one its worker ended (repo.ts).
    p.repo.onJobEnded = (jobId) => {
        const job = p.repo.getJob(jobId);
        if (job) track(services.onJobFinished(job));
    };
    return services;
}
