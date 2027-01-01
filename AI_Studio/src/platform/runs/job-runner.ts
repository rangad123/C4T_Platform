import { allJourneysFailed, journeyOutcomes, storeJourneyOutcomes } from "./journey-outcomes.js";
import type { KnownBugFailure } from "../../engine/generators/types.js";
import fs from "node:fs/promises";
import { concurrencyAllowed, riskyGateFor } from "../../engine/api/concurrency.js";
import type { ApiListRow } from "../../engine/identity/access.js";
import { effectiveLimits, levelOf } from "../../engine/levels.js";
import path from "node:path";
import type { Config } from "../../config.js";
import type { EngineContext, EngineEvent } from "../../engine/context.js";
import type { JobMeter } from "../../engine/llm/metered.js";
import { executorFor, isBuiltInAdapterId, type ScriptExecutor } from "../../engine/frameworks/index.js";
import type { BrowserLocale } from "../../engine/validation/runner.js";
import { createLlmClientOrUnavailable, type LlmClient } from "../../engine/llm/provider.js";
import { runGeneration, type ExploreCheckpoint, type GenerationRequest, type GenerationSummary } from "../../engine/orchestrator.js";
import type { Scenario, TestSpec } from "../../engine/spec/schema.js";
import { runValidationOnly, type TestToValidate } from "../../engine/validate-only.js";
import { runVariantsJob, type VariantTest } from "../../engine/validation/variants.js";
import { runEnvironmentJob } from "../../engine/environments/run.js";
import { pruneAuthoringTraces } from "../../engine/web/author.js";
import { deleteOperationsOf, deleteOperationsOfSpec, mergeOperations } from "../../engine/cleanup/helper.js";
import type { CleanupRequest } from "../../engine/cleanup/run.js";
import { CleanupStore } from "../environments/cleanup-store.js";
import { applyFrameworkSettings, FrameworkSettingsStore } from "../projects/framework-settings-store.js";
import { applyDeviceFarm } from "../mobile/device-farm-run.js";
import { applyExecutorPolicy, customRunInputs } from "../custom-scripts/run.js";
import { assertAllowedTarget } from "../http/net-guard.js";
import { guardedFetch } from "../http/guarded-fetch.js";
import { isLoadSpec } from "../../engine/performance/load.js";
import { loadTargetProblem } from "../http/load-guard.js";
import { prepareEnvironmentRun } from "../environments/run.js";
import { plainRequestOf, runPlainJob } from "../authoring/plain-run.js";
import { afterCaseJob } from "../cases/scripts.js";
import { writeCasesFromRequirements } from "../cases/agent.js";
import { takeAgentOutcome } from "../testing-agents/on-runner.js";
import type { AgentOnRunnerRequest } from "../../agent/agent-mode.js";
import { runAgentJob } from "../testing-agents/run.js";
import { resetBeforeRun } from "../environments/test-data-reset-run.js";
import { DataSetStore } from "../environments/store.js";
import { IdentityStore } from "../environments/identity-store.js";
import { tryExpandBlocks } from "../../engine/blocks/expand.js";
import { blocksFor, blockView } from "../authoring/block-store.js";
import { LocatorStore } from "../authoring/locator-store.js";
import { tryResolveSpecRefs } from "../../engine/locators/refs.js";
import { cancelSummary } from "./cancel-summary.js";
import { carriedTests, loadCheckpoint } from "../explore/resume.js";
import { createFrameSink } from "../../engine/frames/sink.js";
import { frameHub } from "../explore/frame-hub.js";
import { exploredObjectivesOf, saveExploration } from "../explore/store.js";
import { PLAN_ARTIFACT, PLAN_FILE, planOptionsOf, requireStoredPlan } from "../explore/plan-store.js";
import { planFamilies, planTotal } from "../../engine/planning/preview.js";
import { RepoSink } from "./repo-sink.js";
import { nothingRanMessage, pinRunVersions, ReviewStore, withJobStarter } from "../reviews/store.js";
import { deviceOpenerFor } from "../mobile/phone-device.js";
import { MobileTargetSchema } from "../../engine/mobile/target.js";
import type { DeviceOpener } from "../../engine/mobile/explore/types.js";
import { appFileChecks } from "../../engine/mobile/quality/app-file.js";
import { addAppFileChecks } from "../../engine/mobile/quality/explore.js";
import { createQualityTests } from "../../engine/mobile/quality/create.js";
import { keyOfStoredFile } from "../storage/object-store.js";
import { DbProbeStore } from "../environments/db-probe-store.js";
import { SecretBox } from "../secrets/secrets.js";
import { AgentInputsStore } from "../testing-agents/inputs-store.js";
import { envSecrets } from "../runners/agent-routing.js";
import { runSecretValues } from "../../engine/evidence/secret-policy.js";
import { secretValuesOf } from "../../engine/auth/storage-state.js";
import { prepareJobSignIn, type JobSignIn } from "../environments/hard-signin-service.js";
import { meterFor, PERSONAL_KEY_MODEL, usageStoreFor } from "../ai/usage-store.js";
import { routedLlmForJob } from "../ai/llm-routing.js";
import { answerersOf, JobResponseCache, ResponseCacheStore, responseCacheOn } from "../ai/llm-response-cache.js";
import { NotesStore } from "../knowledge/notes-store.js";
import type { SiteNote } from "../../engine/memory/notes.js";
import { aiOwnerOfJob, configuredLlmForJob, jobSentenceOf, resolveAiFor, type WorkAi } from "../ai/config.js";
import { analyseAfterExploration, ANALYSIS_OVER_TIME, ANALYSIS_STOPPED } from "../knowledge/app-analysis.js";
import { AppIntelStore, withWorkflowDecisions } from "../knowledge/app-intel-store.js";
import { objectiveInputsOf, usableRules, usableWorkflows, type AppKnowledge } from "../../engine/planning/planner.js";
import { jobPersonGate } from "../mobile/phone-person-gate.js";
import { agentServiceOf, RunnerAgentError } from "../runners/agent-services.js";
import { exploreOnRunner } from "../explore/dispatch.js";
import { objectivesOf } from "../explore/task.js";
import { projectSetupOf } from "../projects/setup.js";
import { handOverExploreLlm } from "../explore/llm.js";
import { handOverExploreSinks } from "../explore/sink.js";
import { EXPLORE_ADAPTER_ID } from "../explore/task.js";
import { knownApisOf } from "../../engine/memory/probe-reuse.js";
import { accessContextOf, KnowledgeStore } from "../knowledge/store.js";
import { KNOWLEDGE_STALE, STALE_KINDS, type KnowledgeStaleData, type StaleKind } from "../knowledge/reuse-metrics.js";
import { claimDiscovery, discoveryClaimKey } from "../knowledge/claim.js";
import { openApiHintOf } from "../knowledge/http-reuse.js";
import { secretValues } from "../../engine/memory/session.js";
import { noteRunInMemory, type RunJourneyResult } from "../knowledge/memory-store.js";
import { runnersOnly } from "../runners/runner-only.js";
import { infraFailureEvent } from "../preflight/requirements.js";
import { blockedError } from "../../engine/preflight/run.js";
import { preflightForJob } from "../preflight/service.js";
import { maxRunnerWaits, waitForRunner } from "../preflight/runner-grace.js";
import { jobOwnerId } from "../runners/agent-store.js";
import { LEASE_LOST, onHandover } from "../runners/runner-handover.js";
import { PHASES, TERMINAL_STATES, type JobRow, type Repo } from "../repo.js";
import type { Platform } from "../bootstrap.js";
import { verifyAfterJob } from "../findings/verify-service.js";
import { checkFix } from "../findings/regression-service.js";
import type { ArtifactStore } from "../storage/storage.js";
import { foundProblemsNote, ruleBasedRun, runsWithoutAi } from "../testing-agents/rule-based.js";
import { localizationRunEnd } from "../agent-outcomes/localization.js";
import type { AppModel } from "../../engine/understanding/app-model.js";

const LEASE_MS = 60_000;

export interface RunnerDeps {
    repo: Repo;
    store: ArtifactStore;
    config: Config;
    llm: LlmClient;
    /** Builds the per-job model client. Tests hand in a scripted double; production leaves it unset. */
    makeLlm?: (config: Config) => LlmClient;
    /** Builds the per-job fast model client (model routing). Tests hand in a scripted double; production builds it from LLM_MODEL_FAST / Settings. */
    makeFastLlm?: (config: Config) => LlmClient;
    /** Opens the phone for AI phone exploration. Tests hand in an in-memory phone or the fake adb; production leaves it unset (this computer's adb or a runner, see phone-device.ts). */
    openDevice?: DeviceOpener;
    /** Called once after a job's final status is recorded (run summaries, alerts). Failures here never reach the job. */
    onJobFinished?: (job: JobRow) => void | Promise<void>;
    /** C11 hand-over (schedule-services.ts, a security wiring point): keeps a run's cross-account evidence as a draft in Security. Unset: none. */
    /** The Q4 gate's "authorization" value (schedule-services.ts, a security wiring point): a current client authorization for the application. Unset: never. */
    hasCurrentAuthorization?: (projectId: string, appUrl: string) => boolean;
    handOverCrossAccount?: (input: { projectId: string; origin: string; rows: readonly ApiListRow[]; source: { runId: string; findings: string[] } }) => { applicationName: string } | undefined;
}

/** The heartbeat failing this many times in a row counts as a lost lease: about half a lease, so the job stops before another worker takes it. */
const MAX_BEAT_FAILURES = 6;

/**
 * How long the job only waited for a runner: some task of it was queued (the runner was busy with other work) while none of its tasks was
 * running. Any task counts, the first or a later chunk or batch; 0 for a job run here.
 */
export function runnerWaitMs(db: Repo["db"], jobId: string, nowMs: number = Date.now()): number {
    const rows = db.all<{ created_ms: number; claimed_ms: number | null; finished_ms: number | null }>("SELECT created_ms, claimed_ms, finished_ms FROM agent_tasks WHERE job_id = ?", jobId);
    const num = (v: number | null) => (v == null ? undefined : Number(v));
    const waits = rows.map((r) => [Number(r.created_ms), num(r.claimed_ms) ?? num(r.finished_ms) ?? nowMs] as const);
    const runs = rows.filter((r) => r.claimed_ms != null).map((r) => [Number(r.claimed_ms), num(r.finished_ms) ?? nowMs] as const);
    const points = [...new Set([...waits, ...runs].flat())].sort((a, b) => a - b);
    const covers = (spans: readonly (readonly [number, number])[], a: number, b: number) => spans.some(([s, e]) => s <= a && b <= e);
    let waited = 0;
    for (let i = 1; i < points.length; i++) {
        const [a, b] = [points[i - 1]!, points[i]!];
        if (covers(waits, a, b) && !covers(runs, a, b)) waited += b - a;
    }
    return waited;
}

/**
 * The job's time limit: `onOver` after `limitMs` of running. Time spent only waiting for a runner to take the job's tasks (`waitedMs`) is not
 * running, so each time the limit is reached it moves on by the wait not yet counted. Returns the stop of the timer.
 */
export function jobDeadline(limitMs: number, waitedMs: () => number, onOver: () => void): () => void {
    let counted = 0;
    let timer: ReturnType<typeof setTimeout>;
    const reached = () => {
        const more = waitedMs() - counted;
        if (more > 1000) {
            counted += more;
            timer = setTimeout(reached, more);
        } else onOver();
    };
    timer = setTimeout(reached, Math.max(0, limitMs));
    return () => clearTimeout(timer);
}

export const jobOverTime = (minutes: number) => `This job was stopped because it ran longer than ${minutes} minute${minutes === 1 ? "" : "s"}, the limit on this server (JOB_MAX_MINUTES).`;

/**
 * One tick of a job's lease timer. A throw from here would have no one to catch it (and take the whole worker down), so a database that fails is
 * counted instead, and only a run of failures gives the job up.
 */
/**
 * The Q4 gate of a job's risky checks (C8, C3e), from this server's own setting only: a job's options never set it, so no customer job can
 * ask for "bench" or "fixture". "authorization": the project holds a current client authorization for the job's application
 * (security/authorization-gate.ts, through RunnerDeps.hasCurrentAuthorization), read from the project's records when the job starts.
 */
export function riskyChecksGateOf(config: Pick<Config, "BENCH_RISKY_CHECKS">, authorized = false): GenerationRequest["riskyChecksGate"] {
    return config.BENCH_RISKY_CHECKS ? "bench" : authorized ? "authorization" : undefined;
}

export function leaseTick(o: { beat: () => boolean; cancelRequested: () => boolean; lost: () => void; cancel: () => void }): () => void {
    let failures = 0;
    return () => {
        try {
            if (!o.beat()) o.lost();
            if (o.cancelRequested()) o.cancel();
            failures = 0;
        } catch (err) {
            console.warn("[job] heartbeat failed:", err);
            if (++failures >= MAX_BEAT_FAILURES) o.lost();
        }
    };
}

/** Every run of the job in the language and time zone saved with the project (owner 2026-12-18); none saved yet: the executor as it is. */
export function inProjectLocale(executor: ScriptExecutor, l: BrowserLocale | undefined): ScriptExecutor {
    if (!l) return executor;
    const execute: ScriptExecutor["execute"] = (a, b, e, o) => executor.execute(a, b, { ...e, run: { ...e.run, browserLocale: e.run.browserLocale ?? l } }, o);
    return Object.assign(Object.create(executor) as ScriptExecutor, { execute });
}

/** A verification job: the findings of the run it names, or a claimed fix, are verified through `executor`; this job tells the outcome. */
async function runVerifyJob(p: Platform, job: JobRow, executor: ScriptExecutor, signal: AbortSignal, emit: EngineContext["emit"], llm?: LlmClient, savedSignIn = false): Promise<void> {
    const source = job.options.verifyJobId ? p.repo.getJob(job.options.verifyJobId) : undefined;
    if (!job.options.fixCheck && (!source || source.projectId !== job.projectId)) throw new Error("The run whose findings this job verifies no longer exists.");
    emit({ stage: "validation", kind: "job_started", message: job.options.fixCheck ? `Checking the fix ${job.options.fixCheck.source} claimed.` : `Verifying the findings of run ${source!.id.slice(0, 8)}.` });
    const execute: Parameters<typeof checkFix>[2]["execute"] = (a, b, e, x) => executor.execute(a, b, e, x);
    const ranOn = executor.remote ? "the runner" : "the platform";
    if (job.options.fixCheck) {
        const done = await checkFix(p, job, { execute, signal, ranOn, savedSignIn });
        const fixed = done.filter((d) => d.fixed).length;
        emit({ stage: "validation", kind: "finding_verification", message: `Fix check (${job.options.fixCheck.source}): ${fixed} of ${done.length} finding${done.length === 1 ? "" : "s"} fixed.${done.filter((d) => !d.fixed).map((d) => ` ${d.reason}`).join("")}` });
        return;
    }
    const r = await verifyAfterJob(p, source!, { execute, signal, ranOn, harvested: true, savedSignIn, ...(llm ? { llm } : {}) });
    const counts = new Map<string, number>();
    for (const v of r?.verified ?? []) counts.set(v.to, (counts.get(v.to) ?? 0) + 1);
    const told = [...counts].map(([to, n]) => `${n} ${to.replace(/_/g, " ")}`);
    if (r?.skipped.length) told.push(`${r.skipped.length} not verified`);
    emit({ stage: "validation", kind: "finding_verification", message: told.length ? `Findings verified: ${told.join(", ")}.${r?.stopped ? ` ${r.stopped}` : ""}` : "No finding was waiting for verification." });
}

/** Executes one claimed job end to end and records its final state. Never throws. */
export async function runJob(deps: RunnerDeps, job: JobRow, owner: string): Promise<void> {
    // What the AI writes in this job is the change of the person who started it, for review (review-store.ts).
    return withJobStarter(job.options.startedBy, () => runJobAs(deps, job, owner));
}

/** The project's notes for the AI as an exploration request field (none: no field). */
/** States in which a finding no longer waits for anything (a verdict or a closing state). */
const SETTLED = ["fixed", "accepted_risk", "not_a_bug", "duplicate"];
/** The test has a Fixed finding and no open one: its issue links are resolved. */
export function resolvedByFix(db: Repo["db"], testId: string): boolean {
    const states = db.all<{ state: string }>("SELECT state FROM candidate_findings WHERE test_id = ?", testId).map((r) => r.state);
    return states.includes("fixed") && states.every((x) => SETTLED.includes(x));
}

/**
 * How the test's open findings failed it (V1's same-failure rule, engine/findings/classify.ts): the step their attempts failed at most,
 * when that step is still the same check with the same expected value, else the first line of their error.
 */
export function trackedFailures(db: Repo["db"], testId: string, spec: TestSpec): KnownBugFailure[] {
    const rows = db.all<{ state: string; attempts_json: string; finding_json: string }>("SELECT state, attempts_json, finding_json FROM candidate_findings WHERE test_id = ?", testId);
    const out: KnownBugFailure[] = [];
    for (const r of rows.filter((x) => !SETTLED.includes(x.state))) {
        let attempts: Array<{ outcome?: string; failedStep?: number; check?: string; value?: string; error?: string }> = [];
        let observed = "";
        try {
            attempts = JSON.parse(r.attempts_json);
            observed = String((JSON.parse(r.finding_json) as { observed?: unknown }).observed ?? "");
        } catch {
            /* unreadable: no way known */
        }
        const failed = attempts.filter((a) => a.outcome === "failed");
        const counts = new Map<number, number>();
        for (const a of failed) if (a.failedStep) counts.set(a.failedStep, (counts.get(a.failedStep) ?? 0) + 1);
        const step = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
        const at = step !== undefined ? (spec.steps[step - 1] as Record<string, unknown> | undefined) : undefined;
        const a = failed.find((x) => x.failedStep === step);
        const same = at && a && (a.check ?? "") === String(at.check ?? "") && (a.value === undefined || a.value === String(at.expected ?? ""));
        if (step !== undefined && same) out.push({ step });
        else {
            const firstLine = (a?.error ?? failed[0]?.error ?? observed).split("\n")[0]!.trim();
            if (firstLine) out.push({ firstLine: firstLine.slice(0, 500) });
        }
    }
    return out;
}

/**
 * Bugs filed for the tests of a run (issue links): such a test renders as `test.fail()` with the bug's reference, so it stays green while
 * the bug is there and says "seems fixed" when it passes. Only a failure the way its open findings failed it is the expected one
 * (trackedFailures); another failure is reported as a failure of its own. A link is open until a person removes it (the tracker's own state
 * is not read), or until the test's finding is Fixed (regression-service.ts checkFix) with none of its findings open: the link is kept,
 * resolved, and the test runs normally, so a bug that comes back fails it and reopens the finding, which makes the link count again.
 */
export function knownBugsOf(db: Repo["db"], tests: TestToValidate[]): { knownBugs?: Record<string, string>; knownBugFailures?: Record<string, KnownBugFailure[]> } {
    const out: Record<string, string> = {};
    const how: Record<string, KnownBugFailure[]> = {};
    for (const t of tests) {
        if (resolvedByFix(db, t.handle.id)) continue;
        const link = db.all<{ external_id: string; url: string }>("SELECT external_id, url FROM issue_links WHERE test_case_id = ? ORDER BY created_at DESC LIMIT 1", t.handle.id)[0];
        if (!link) continue;
        out[t.handle.testId] = `${link.external_id} ${link.url}`.trim();
        const ways = t.spec ? trackedFailures(db, t.handle.id, t.spec) : [];
        if (ways.length) how[t.handle.testId] = ways;
    }
    return { ...(Object.keys(out).length ? { knownBugs: out } : {}), ...(Object.keys(how).length ? { knownBugFailures: how } : {}) };
}

async function siteNotesOf(repo: Repo, projectId: string): Promise<{ siteNotes?: SiteNote[] }> {
    const notes = await new NotesStore(repo.db.sql).forEngine(projectId);
    return notes.length ? { siteNotes: notes } : {};
}

/**
 * What is known about the application, read as it is now (app-intel-store.ts): the latest model version, the rules a source states or a
 * person confirmed, the workflows a source states, and what exploration objectives are built from (`objectiveInputsOf`: constrained form
 * fields, transitions, workflow steps with page and endpoint). Never part of the job's stored options. None until the application was analysed.
 */
export async function appKnowledgeOf(repo: Repo, projectId: string): Promise<{ appKnowledge?: AppKnowledge }> {
    const intel = new AppIntelStore(repo.db.sql);
    // One read of the latest version: the workflows, their decisions and the objective inputs all come from it.
    const version = await intel.latest(projectId);
    if (!version) return {};
    const latest = { modelVersionId: version.id, workflows: withWorkflowDecisions(version.model.workflows, await intel.workflowDecisions(projectId)) };
    const rules = usableRules(await intel.rules(projectId)).map((r) => ({ ref: r.ref, kind: r.kind, description: r.description, expected: r.expected, explicitness: r.explicitness, workflows: r.workflows, status: r.status }));
    // A workflow a person rejected is left out; one they confirmed counts as confirmed by a person, whatever source guessed it.
    const decided = latest.workflows.filter((w) => w.decision?.status !== "rejected").map((w) => (w.decision?.status === "confirmed" ? { ...w, sourceType: "user_confirmed" as const } : w));
    const usable = usableWorkflows(decided);
    const workflows = usable.map((w) => ({ id: w.id, name: w.name, steps: w.steps.map((x) => ({ order: x.order, action: x.action })), preconditions: w.preconditions, postconditions: w.postconditions, roles: w.roles, sourceType: w.sourceType }));
    // What exploration objectives are built from (explore/objectives.ts): never part of a prompt.
    // A workflow no source states gives exploration only its pages (an explore-only objective): never its name, steps or outcomes.
    return { appKnowledge: { modelVersionId: latest.modelVersionId, rules, workflows, objectiveInputs: objectiveInputsOf(version.model, usable, decided.filter((w) => !usable.includes(w))) } };
}

/** What the AI's understanding adds to a crawled model; a crawl that was not read by the AI has none (orchestrator.ts). */
type AppReading = Pick<AppModel, "siteType" | "purpose" | "features" | "journeys">;
/** The model's AI reading, or undefined when it has none (site type "unknown" and no journeys: discovery's own model). */
function readingOf(m: AppModel | null | undefined): AppReading | undefined {
    if (!m || (m.siteType === "unknown" && !m.journeys?.length)) return undefined;
    return { siteType: m.siteType, purpose: m.purpose, features: m.features, journeys: m.journeys };
}

export type JobLlmDeps = Pick<RunnerDeps, "repo" | "config" | "makeLlm" | "makeFastLlm">;

/**
 * The model a job uses, as a server-side job builds it: which AI and who pays (ai-config.ts), routing to the fast model (llm-routing.ts) and
 * the usage meter (engine/llm/metered.ts). `emit` is where routing tells the job about escalations. Also used for an exploration on a runner,
 * whose model calls come back here (explore-llm.ts).
 */
export async function jobLlm(deps: JobLlmDeps, job: JobRow, emit: (e: EngineEvent) => void): Promise<{ ai: WorkAi; meter: JobMeter | null; rawLlm: LlmClient; llm: LlmClient; responseCache: JobResponseCache | null }> {
    const { repo, config } = deps;
    // Which AI this job uses and who pays: the project's AI model when its starter (a schedule's or trigger's maker) may use it, else their
    // chosen key, read once, here (ai-config.ts).
    const resolved = await resolveAiFor({ sql: repo.db.sql, config }, aiOwnerOfJob(job.options), job.projectId, job.options.aiModel);
    // A job is read by everyone on its project: a blocked job says so in words that name no key and no person.
    const ai: WorkAi = resolved.blocked ? { ...resolved, blocked: jobSentenceOf(resolved.blocked) } : resolved;
    // A client per job so its token usage is this job's alone (the shared client's counters span jobs).
    // Every model call of the job is counted and checked against the AI budgets before it is made (engine/llm/metered.ts).
    const meter = meterFor(repo, config, job, undefined, ai.billing);
    // With a fast model set, routine steps go to it and hard ones (or ones it fumbles) to the main model; without one this is the main client itself (llm-routing.ts).
    // A project's own configuration keeps to its own models: the server's fallback and fast models are never used for it (ai-config.ts).
    const rawLlm =
        ai.source === "server"
            ? routedLlmForJob({ db: repo.db, config, emit }, job, (deps.makeLlm ?? createLlmClientOrUnavailable)(config), deps.makeFastLlm ? { fast: deps.makeFastLlm(config) } : {})
            : configuredLlmForJob({ sql: repo.db.sql, db: repo.db, config }, job, ai, deps.makeLlm);
    const withMeter = (c: LlmClient) => (meter ? meter.wrap(c) : c);
    // The AI response cache sits outside the meter: a stored answer is no model call and counts against no limit (llm-response-cache.ts).
    const responseCache = responseCacheFor(deps, job, ai, rawLlm, emit);
    return { ai, meter, rawLlm, llm: responseCache ? responseCache.wrap(rawLlm, withMeter) : withMeter(rawLlm), responseCache };
}

/** The run's sign-in secrets as its events mask them (an answer holding one is never kept by the response cache). */
function jobSecretsOf(repo: Repo, job: JobRow): string[] {
    const c = repo.getApplication(job.applicationId)?.credentials;
    return [...envSecrets({ credentials: c?.password ? { username: c.username ?? "", password: c.password } : undefined, apiToken: c?.apiToken, apiAuthHeader: c?.apiAuthHeader }), c?.totpSecret, c?.oauth2?.clientSecret].filter((s): s is string => typeof s === "string" && s.length >= 4);
}

/**
 * The job's view of the AI response cache, or null when it is off: for the server (LLM_RESPONSE_CACHE), for this run (`responseCache: false`,
 * or "Explore everything again"), or when there is no AI to answer. Every key and model of the project shares its answers, whoever runs
 * it; only a fallback model's answer is not kept (answerersOf).
 */
function responseCacheFor(deps: JobLlmDeps, job: JobRow, ai: WorkAi, rawLlm: LlmClient, emit: (e: EngineEvent) => void): JobResponseCache | null {
    const { repo, config } = deps;
    if (!responseCacheOn(config) || job.options.responseCache === false || job.options.fullExploration || ai.blocked || rawLlm.modelName === "unavailable") return null;
    try {
        // The server's key is routed for a job (fast and planning models, llm-routing.ts): their answers are kept too.
        const answerers = answerersOf(config, ai, rawLlm.modelName, true);
        const usage = usageStoreFor(repo.db, config);
        return new JobResponseCache({
            store: new ResponseCacheStore(repo.db.sql),
            projectId: job.projectId,
            jobId: job.id,
            answerers,
            secrets: jobSecretsOf(repo, job),
            addUsage: (d) => usage.addUsage(d),
            billing: ai.billing,
            emit,
            modelName: rawLlm.modelName,
        });
    } catch {
        // Without the cache the job runs as before.
        return null;
    }
}

/** Why a run with no failed stage only partly completed (MM-LIVE B14): its tests without a clear result. */
export function partialNote(s: Pick<GenerationSummary, "testsValidated" | "testsNeedingReview" | "testsFailedValidation">, total: number, ruleBased = false): string {
    // A rule-based run's finding is a fixed rule's result: when every test passed or found one, the run completed.
    if (ruleBased && !s.testsFailedValidation && s.testsValidated + s.testsNeedingReview === total) return foundProblemsNote(s.testsNeedingReview, total);
    const parts = [s.testsNeedingReview ? `${s.testsNeedingReview} ${s.testsNeedingReview === 1 ? "needs" : "need"} review` : "", s.testsFailedValidation ? `${s.testsFailedValidation} failed` : ""].filter(Boolean);
    return `Not every one of its ${total} tests has a clear result${parts.length ? `: ${parts.join(", ")}` : ""}.`;
}

async function runJobAs(deps: RunnerDeps, job: JobRow, owner: string): Promise<void> {
    const { repo, store, config } = deps;
    // The job's events and its agents' actions go through this sink's ordered queue, with the sink's database-only writes (repo-sink.ts).
    const sink = new RepoSink(repo, store, { id: job.id, projectId: job.projectId, applicationId: job.applicationId, mode: job.options.mode });
    // Set when a graceful restart hands this job over (runner-handover.ts): from then on the engine's writes for it are not made.
    let handingOver = false;
    // The engine's sink calls that are still going: the hand-over waits for them before it releases the lease.
    const going = new Set<Promise<unknown>>();
    // What the engine writes through: the same sink, closed by a hand-over (fenceSink).
    const engineSink = fenceSink(sink, () => handingOver, going);
    const llmEmit = (e: EngineEvent) => (job.options.mode === "validate" || handingOver ? undefined : sink.event(e));
    // Set first thing inside the try below: a failure while the job's AI is made then ends the job with its own reason.
    let jl: Awaited<ReturnType<typeof jobLlm>> | undefined;

    const abort = new AbortController();
    let leaseLost = false;
    // Set when the job ran past JOB_MAX_MINUTES: the reason it is recorded as failed.
    let overTime: string | undefined;
    // A job handed over at a graceful restart carries on: its time limit counts from when it first started, not from this attempt.
    // Read before the lease ticker starts: a failed read then leaves no lease renewed forever.
    const handedOverBefore = !!job.startedAt && !!repo.db.get("SELECT 1 FROM agent_events WHERE job_id = ? AND kind = 'job_handed_over'", job.id);
    const spentMs = handedOverBefore ? Math.max(0, Date.now() - Date.parse(job.startedAt!)) : 0;
    const ticker = setInterval(
        leaseTick({
            beat: () => repo.heartbeat(job.id, LEASE_MS, owner),
            cancelRequested: () => repo.isCancelRequested(job.id),
            lost: () => {
                leaseLost = true;
                // The reason tells a runner executor not to cancel its task: the attempt that takes the job next picks it up (runner-handover.ts).
                abort.abort(LEASE_LOST);
            },
            cancel: () => {
                abort.abort();
                // A stopped job shows nothing more.
                frameHub.drop(job.id);
            },
        }),
        5_000,
    );
    const maxMinutes = config.JOB_MAX_MINUTES ?? 120;
    const stopDeadline =
        maxMinutes > 0
            ? jobDeadline(maxMinutes * 60_000 - spentMs, () => runnerWaitMs(repo.db, job.id), () => {
                  overTime = jobOverTime(maxMinutes);
                  abort.abort();
              })
            : undefined;
    let cacheNoted = false;
    // Terminal writes only while we still hold the lease; otherwise another worker owns the job now.
    // Everything the job wrote before is stored first, so its final status never comes before its last event.
    const finish = async (status: "COMPLETED" | "PARTIALLY_COMPLETED" | "FAILED", error?: string) => {
        // What the AI response cache did for this job (llm-response-cache.ts), before the status: a live view stops reading at the status.
        const cacheSummary = cacheNoted ? undefined : jl?.responseCache?.summary();
        cacheNoted = true;
        if (cacheSummary) llmEmit(cacheSummary);
        // The AI call summary too (engine/llm/metered.ts; told once, the finally's call adds nothing).
        jl?.meter?.finish();
        await sink.writes.flush();
        if (repo.ownsJob(job.id, owner)) repo.setJobStatus(job.id, status, error === undefined ? undefined : sink.mask(error));
        else console.warn(`[job ${job.id.slice(0, 8)}] lease lost; not recording final status ${status}`);
    };
    const emit: EngineContext["emit"] = (e) => {
        // Handed over: the next platform process writes this job's events now.
        if (handingOver) return;
        sink.event(e);
        const line = `[job ${job.id.slice(0, 8)}] ${e.stage}/${e.kind}: ${sink.mask(e.message)}`;
        if (e.level === "error") console.error(line);
        else if (process.env.LOG_LEVEL === "debug") console.log(line);
    };
    const o = job.options;
    const validateOnly = o.mode === "validate";
    // A graceful restart while this job waits for a runner (runner-handover.ts): the runner keeps going and the next platform process takes the
    // job up again. Here, in this order, so that nothing of this attempt is written after the lease is released, even with several tests of the
    // job going at once: no more lease beats; no new write starts (the engine's calls, its events, the runner executor's: isHandedOver); the
    // writes already going are waited for and stored; the tests without a result go back to what they were; the queue is closed; the lease
    // is released.
    const unhook = onHandover(job.id, async () => {
        handingOver = true;
        clearInterval(ticker);
        stopDeadline?.();
        await Promise.allSettled([...going]);
        // An exploration on a runner: the saves still being applied are stored and its AI usage written; the next process carries on (explore-sink.ts).
        await handOverExploreSinks(job.id).catch(() => undefined);
        await handOverExploreLlm(job.id).catch(() => undefined);
        // An agent run is not taken up again after a restart (agent-run.ts ends one that had started): its runner task is stopped, not left going.
        if (job.options.mode === "agent") {
            const svc = agentServiceOf(job.projectId);
            for (const t of svc?.store.tasksOfJob(job.id) ?? []) if (t.adapterId === EXPLORE_ADAPTER_ID && (t.status === "queued" || t.status === "running")) svc!.store.requestCancel(t.id);
        }
        await sink.writes.flush();
        const restored = await sink.restoreInterrupted();
        sink.event({ stage: "orchestration", kind: "job_handed_over", level: "warn", message: `The platform is restarting. This run carries on on its runner, and the platform takes it up again when it is back. A test is not run again unless it changed meanwhile.${restored ? ` ${restored === 1 ? "One test without a result yet is" : `${restored} tests without a result yet are`} back to what ${restored === 1 ? "it was" : "they were"} until then.` : ""}` });
        await sink.writes.flush();
        sink.writes.close();
        if (!repo.handOverJob(job.id, owner)) console.warn(`[job ${job.id.slice(0, 8)}] could not be handed over: its lease had moved on`);
        frameHub.drop(job.id);
        // Usage written, but no call summary: the job has not ended, it goes on in the next process.
        jl?.meter?.handOver();
    });

    // This job's scratch files (each run's folder: page snapshots, reports, traces, recordings) are its own and go when it ends.
    const jobScratch = path.join(config.scratchDir, `job-${job.id}`);
    try {
        jl = await jobLlm(deps, job, llmEmit);
        const { ai, rawLlm, llm } = jl;
        // A person's own key: the tests' provenance does not name its model.
        if (ai.billing.owner === "personal") sink.modelShownAs = PERSONAL_KEY_MODEL;
        const app = repo.getApplication(job.applicationId);
        if (!app) throw new Error("Application record not found");
        const projectLocale = repo.projectLocale(job.projectId);
        // The run's sign-in details are masked in every event, error and reason this job writes (redact-text.ts).
        // envSecrets adds the Basic-auth (base64 "user:password") forms and an auth header's value part, which the text may quote instead.
        const c = app.credentials;
        sink.addSecrets([...envSecrets({ credentials: c?.password ? { username: c.username ?? "", password: c.password } : undefined, apiToken: c?.apiToken, apiAuthHeader: c?.apiAuthHeader }), c?.totpSecret, c?.oauth2?.clientSecret]);
        // Phase 5: verifying a finished run's findings on the project's runner (findings/verify-service.ts). The attempts go through this
        // job's executor, which is the starter's runner, as a run's tests do; the job's model only explains open classes (none when blocked).
        if (o.mode === "verify") {
            // The attempts start signed in with the saved sign-in and read the test mailbox, as the run's tests did (hard-signin-service.ts).
            const verifyCtx = { emit, executor: inProjectLocale(executorFor({ projectId: job.projectId, jobId: job.id, mode: o.mode }), projectLocale) } as unknown as EngineContext;
            const signIn = await prepareJobSignIn(verifyCtx, repo.db, config, job.projectId, app.url);
            if (signIn.stop) {
                emit({ stage: "orchestration", kind: "sign_in_expired", level: "error", message: signIn.stop });
                await finish("FAILED", signIn.stop);
                return;
            }
            await runVerifyJob({ ...deps, db: repo.db, sql: repo.db.sql }, job, verifyCtx.executor!, abort.signal, emit, ai.blocked ? undefined : llm, Boolean(signIn.savedSession));
            if (abort.signal.aborted) throw abort.signal.reason ?? new Error("Cancelled");
            await finish("COMPLETED");
            return;
        }
        // The starter's key cannot be used: the AI work stops here, in plain words. A run of existing tests needs no AI and goes on, and so
        // do a rule-based agent's run and an API-only exploration (rule-based.ts runsWithoutAi).
        if (ai.blocked && !validateOnly && !runsWithoutAi(o.agentId, o.targets, o.visionChecks)) throw new Error(ai.blocked);
        // Preflight (preflight/requirements.ts): what this run needs, checked before any AI call. On a runner platform this is the server's
        // part; the runner checks its browser and the addresses before its engine starts (explore-child.ts). Blocked: nothing runs, no AI is used.
        // A runner that dropped for a moment gets its reconnect grace first (preflight/runner-grace.ts); past it, the checks say so.
        // At most a quarter of the dispatch slots wait at once (maxRunnerWaits), so runners that are offline never hold up other projects.
        if (runnersOnly(config)) await waitForRunner(agentServiceOf(job.projectId), jobOwnerId(o), job.projectId, abort.signal, undefined, maxRunnerWaits(config.DISPATCH_CONCURRENCY));
        const preflight = await preflightForJob({ repo, config, store, llm }, job, ai, runnersOnly(config) ? "server" : "all", abort.signal);
        if (abort.signal.aborted) throw abort.signal.reason ?? new Error("Cancelled");
        if (preflight.readiness === "blocked") {
            await finish("FAILED", blockedError(preflight));
            return;
        }
        // A Test Case Generation run from the requirements alone (SPEC R16): no address, no browser; the requirements generator writes the cases.
        if (o.requirementsOnly) {
            // Cases of unchanged requirements come from the last such run (case-agent.ts, knowledge-cache P2-3); "Explore everything again" writes all.
            const reuse = o.fullExploration ? undefined : { store };
            const written = await writeCasesFromRequirements(repo, job.projectId, llm, emit, abort.signal, reuse);
            await finish(written ? "COMPLETED" : "FAILED", written ? undefined : "The AI wrote no test cases from the requirements.");
            return;
        }
        const ctx: EngineContext = {
            config: { ...config, scratchDir: jobScratch },
            llm,
            signal: abort.signal,
            // Where this job's scripts run: this machine today (see engine/frameworks/executor.ts).
            executor: inProjectLocale(executorFor({ projectId: job.projectId, jobId: job.id, mode: job.options.mode }), projectLocale),
            emit,
            ...(deps.handOverCrossAccount ? { handOverCrossAccount: ({ origin, rows, findings }) => deps.handOverCrossAccount!({ projectId: job.projectId, origin, rows, source: { runId: job.id, findings } }) } : {}),
        };
        // C10: the project's database probe, when a person set one up and switched it on (Settings, Test data; db-probe-store.ts).
        const dbProbe = await new DbProbeStore(repo.db.sql, new SecretBox(config.dataDir, config.SECRET_KEY)).probeFor(job.projectId);
        if (dbProbe) ctx.dbProbe = dbProbe;
        // Retries, fallback models, paused providers and which model answered are told to this job (ai-model-reliability.md).
        rawLlm.setEventSink?.((e) => ctx.emit(e));

        // AI phone exploration: the explorer asks for a phone only when the job's targets include one.
        if (o.targets?.includes("mobile") && (o.mode ?? "generate") === "generate" && !o.fromPlan) ctx.openDevice = deviceOpenerFor(job, deps.openDevice);
        // A phone sign-in that needs a person (a one-time code, a captcha) pauses the exploration and asks on the job page (phone-person-gate.ts).
        if (o.targets?.includes("mobile") && (o.mode ?? "generate") === "generate" && !o.fromPlan) ctx.askPerson = jobPersonGate(repo, job.id);
        // Phone repair suggestions (engine/mobile/repair): a run of existing tests may look at the phone after a phone test could not find its element. Opened only then.
        if (o.mode === "validate" && !ctx.openDevice) ctx.openDevice = deviceOpenerFor(job, deps.openDevice);
        // The project's named test accounts (decrypted here, handed only to the engine; never logged or returned).
        let roles: Array<ReturnType<IdentityStore["get"]>[number] & { storageState?: string }> = [];
        try {
            roles = new IdentityStore(repo.db, new SecretBox(config.dataDir, config.SECRET_KEY)).get(job.projectId);
            sink.addSecrets(envSecrets({ roles }));
        } catch {
            // Accounts that cannot be read (for example after the encryption key changed) only disable the checks that need them.
        }
        // The project's test data sets: a spec that names one is rendered once per row, wherever it is rendered.
        const dataSets = new DataSetStore(repo.db).asMap(job.projectId);
        // Shared elements (object repository): a test that refers to one is resolved here, so the engine only ever sees concrete locators.
        // The reference stays in the stored spec (repo.updateTest folds it back); a name that cannot be resolved is a plain failure, never a guess.
        const objects = new LocatorStore(repo.db).index(job.projectId);
        // A repair without AI may try a shared element's other locators (engine/healing/deterministic.ts).
        if (objects) ctx.sharedElements = objects;
        // Reusable steps (blocks) are put in place first, in the same way: the engine only ever sees plain steps (see engine/blocks/expand.ts).
        const blocks = blocksFor(repo.db, job.projectId);
        const view = blockView(repo.db, job.projectId);
        const resolveRefs = (t: { testKey: string; spec: Parameters<typeof tryResolveSpecRefs>[0] }) => {
            const expanded = tryExpandBlocks(t.spec, blocks);
            const r = expanded.ok ? tryResolveSpecRefs(expanded.spec, objects) : { ok: false as const, error: expanded.error };
            if (!r.ok) ctx.emit({ stage: "validation", kind: "test_unrunnable", level: "warn", message: `${t.testKey}: not run. ${r.error}` });
            return r;
        };
        // Records data-changing API tests create are removed after the run, unless this run or the project says otherwise.
        let cleanupEnabled = true;
        try {
            cleanupEnabled = o.cleanupAfter ?? new CleanupStore(repo.db).getEnabled(job.projectId) ?? true;
        } catch {
            /* an unreadable switch keeps cleanup on: leaving records behind is the worse mistake */
        }
        const cleanup: CleanupRequest = { enabled: cleanupEnabled, guard: assertAllowedTarget, fetch: guardedFetch };
        /** DELETE operations the application description knows plus the ones this project's tests spell out: what records created by a POST can be removed with. */
        const projectDeleteOps = (apis: Parameters<typeof deleteOperationsOf>[0]) => mergeOperations(deleteOperationsOf(apis), ...repo.listTests(job.projectId).map((t) => deleteOperationsOfSpec(view(t.spec))));
        ctx.emit({
            stage: "orchestration",
            kind: "job_started",
            message: o.mode === "agent" ? `Agent run started for ${app.url}` : o.mode === "plain" ? `Building a test from your description for ${app.url}` : o.mode === "environment" ? `Run against the environment “${o.environment}” started: ${o.testIds?.length ?? 0} test(s)` : o.mode === "variants" ? `Browser and screen-size check started for ${app.url}: ${o.testIds?.length ?? 0} test(s) on ${(o.variants ?? []).join(", ")}` : validateOnly ? `Validation job started (attempt ${job.attempts}) for ${app.url}: ${o.testIds?.length ?? 0} test(s)` : `Job started (attempt ${job.attempts}) for ${app.url}`,
        });
        // The project's AI model is not one this job's person may use: it runs on their default AI, and says so (ai-config.ts).
        if (ai.note) ctx.emit({ stage: "orchestration", kind: "ai_model_fallback", level: "warn", message: ai.note });
        // Where the project's phone tests run (a device farm, several phones at once): before the framework settings so their time limits still apply. Defaults: nothing changes.
        applyDeviceFarm(ctx, repo, config, job);
        // The project's framework settings (Runners, Frameworks): time limits, workers, headed on an agent, switched-off frameworks. Nothing changes while they are the defaults.
        applyFrameworkSettings(ctx, repo, job);
        // The Explorer view: an exploration and a test built from a sentence may be watched. A picture is only ever taken while someone reads it (platform/explore/frame-hub.ts),
        // and the stored sign-in details are listed so that no field holding one can appear in a picture.
        if (o.mode === "plain" || ((o.mode ?? "generate") === "generate" && !o.fromPlan)) {
            frameHub.addSecrets(job.id, [app.credentials?.password, app.credentials?.totpSecret, app.credentials?.apiToken, ...roles.flatMap((r) => [r.password, r.totpSecret, r.apiToken])]);
            ctx.frames = createFrameSink(frameHub.targetFor(job.id), { secrets: () => frameHub.secretsOf(job.id) });
        }
        // Drafts never run (review-store.ts): each test runs its latest approved version, recorded against this run; a test
        // with none is left out and said to be waiting for approval. The AI writing tests (generate, plain) tries its own drafts.
        const runsTests = o.mode === "validate" || o.mode === "variants" || o.mode === "environment";
        const pins = runsTests ? pinRunVersions(repo.db, job.id, o.testIds ?? []) : undefined;
        if (pins) {
            sink.keepSteps = pins.stale;
            for (const id of pins.waiting) ctx.emit({ stage: "validation", kind: pins.held.has(id) ? "shared_part_changed" : "waiting_for_approval", level: "warn", message: `${repo.getTest(id)?.testKey ?? id}: not run. ${pins.held.get(id) ?? "It is waiting for approval: only approved versions run."}` });
            for (const id of pins.stale) ctx.emit({ stage: "validation", kind: "approved_version_ran", message: `${repo.getTest(id)?.testKey ?? id}: ran its approved version. A newer draft is waiting for approval.` });
            if (pins.waiting.length) {
                const waiting = new Set(pins.waiting);
                o.testIds = (o.testIds ?? []).filter((id) => !waiting.has(id));
                if (o.testIds.length === 0) {
                    await finish("FAILED", nothingRanMessage(pins.waiting.length));
                    return;
                }
            }
        }
        // Code tests in this job: the run policy goes around the executor, and their scripts and helpers are loaded once.
        const custom = customRunInputs(repo, job.projectId, runsTests ? (o.testIds ?? []) : []);
        pins?.applyCustom(custom);
        applyExecutorPolicy(ctx, config, custom.byTest.size > 0);
        for (const name of custom.missing) ctx.emit({ stage: "validation", kind: "custom_helper_missing", level: "warn", message: `A code test imports the helper “${name}”, which this project does not have. Add it on the Code page, or the test will fail.` });

        // The test data reset (when the project or environment has one switched on) comes first: a failure stops the run before any test is touched.
        const reset = await resetBeforeRun(repo, config, job, app, ctx);
        if (reset.stop) {
            await finish("FAILED", reset.stop);
            return;
        }
        // Hard sign-ins: a saved sign-in is checked first ("Still signed in?"); a stale one stops the run before any test is touched.
        // Tests and exploration then start signed in, and email steps read the project's test mailbox (hard-signin-service.ts).
        const signIn: JobSignIn = await prepareJobSignIn(ctx, repo.db, config, job.projectId, app.url, { mailOnly: o.mode === "environment" });
        if (signIn.stop) {
            ctx.emit({ stage: "orchestration", kind: "sign_in_expired", level: "error", message: signIn.stop });
            await finish("FAILED", signIn.stop);
            return;
        }
        // Test accounts signed in by hand: their checks start from the saved sign-in (checked just now) instead of typing the password.
        const accountSessions = signIn.accountSessions ?? {};
        roles = roles.map((r) => (accountSessions[r.name] ? { ...r, storageState: accountSessions[r.name] } : r));
        // A saved sign-in's cookie and storage values are as good as a password: masked in everything this job stores (the project's and each account's).
        sink.addSecrets([...runSecretValues({ roles }), ...(signIn.savedSession ? secretValuesOf(signIn.savedSession.storageState) : [])]);
        // On a platform that runs tests only on runners, a described test and an agent run go to the starter's runner as an explore task
        // of their mode (explore-dispatch.ts), the AI and the saving staying here. Elsewhere they run here.
        const onRunner = runnersOnly(config) ? agentServiceOf(job.projectId) : undefined;
        if (o.mode === "agent") {
            // The AI pursues an objective and keeps its own record (agent-run.ts): the job only says how it ended.
            const runId = o.agentRunId ?? "";
            const pursue = onRunner
                ? async (request: AgentOnRunnerRequest) => {
                      sink.addSecrets(request.secrets ?? []);
                      try {
                          await exploreOnRunner(onRunner, { deps, job, mode: "agent", request, secrets: request.secrets, modelName: llm.modelName, frameworkSettings: frameworkSettingsOf(repo, job.projectId), signal: abort.signal, emit });
                          return takeAgentOutcome(runId);
                      } finally {
                          takeAgentOutcome(runId);
                      }
                  }
                : undefined;
            const ended = await runAgentJob({ repo, store, config, ctx, job, app, roles, ...(signIn.savedSession ? { storageState: signIn.savedSession.storageState } : {}), ...(pursue ? { onRunner: pursue } : {}) });
            await finish(ended.status, ended.error);
            return;
        }
        let summary: GenerationSummary;
        let earlierReading: AppReading | undefined;
        if (o.mode === "environment") {
            // Results for one named environment only: the tests' own validation status and history are never touched.
            const prepared = await prepareEnvironmentRun(repo, config, job, app, roles);
            sink.addSecrets(prepared.secrets);
            // The approved version's steps and code, where a newer draft waits (review-store.ts).
            if (pins) {
                prepared.tests = prepared.tests.map((et) => {
                    if (!pins.stale.has(et.handle.id)) return et;
                    const { custom: hand, ...rest } = et;
                    const approved = custom.byTest.get(et.handle.id);
                    return { ...rest, spec: view(pins.test({ id: et.handle.id, spec: et.spec }).spec), ...(hand && approved ? { custom: { ...hand, content: approved.content } } : {}) };
                });
            }
            for (const id of prepared.missing) ctx.emit({ stage: "validation", kind: "test_missing", level: "warn", message: `Test ${id} no longer exists; skipped` });
            for (const note of prepared.notes) ctx.emit({ stage: "validation", kind: "project_accounts_withheld", level: "warn", message: note });
            summary = await runEnvironmentJob(ctx, { ...prepared.request, render: { ...prepared.request.render, deleteOps: projectDeleteOps((app.model ?? repo.getLatestAppModel(job.projectId))?.apis), notes: (await siteNotesOf(repo, job.projectId)).siteNotes }, cleanup, ...(custom.helpers.length ? { helpers: custom.helpers } : {}) }, prepared.tests, engineSink);
        } else if (o.mode === "plain") {
            // One test described in plain words: built, run for real, stored (see engine/authoring/plain.ts).
            const model = app.model ?? repo.getLatestAppModel(job.projectId);
            const plain = { repo, config, job, app: { ...app, model }, roles, cleanup, dataSets, deleteOps: projectDeleteOps(model?.apis), ...(await siteNotesOf(repo, job.projectId)) };
            summary = onRunner
                ? await exploreOnRunner(onRunner, { deps, job, mode: "plain", request: await plainRequestOf(plain), modelName: llm.modelName, frameworkSettings: frameworkSettingsOf(repo, job.projectId), signal: abort.signal, emit })
                : await runPlainJob({ ...plain, ctx, sink: engineSink });
        } else if (o.mode === "variants") {
            // Compatibility checks only: the tests' own validation status is never touched.
            const tests: VariantTest[] = [];
            for (const id of o.testIds ?? []) {
                const found = repo.getTest(id);
                const t = found && pins ? pins.test(found) : found;
                if (!t || t.projectId !== job.projectId) {
                    ctx.emit({ stage: "validation", kind: "test_missing", level: "warn", message: `Test ${id} no longer exists; skipped` });
                    continue;
                }
                const resolved = resolveRefs(t);
                if (!resolved.ok) continue;
                tests.push({ handle: { id: t.id, testId: t.testKey }, spec: resolved.spec, validationStatus: t.validationStatus, scriptId: repo.getCurrentScript(t.id)?.id as string | undefined, ...(custom.byTest.has(t.id) ? { custom: { filename: custom.byTest.get(t.id)!.filename, content: custom.byTest.get(t.id)!.content } } : {}) });
            }
            summary = await runVariantsJob(ctx, { url: app.url, credentials: app.credentials, roles, dataSets, ...(custom.helpers.length ? { helpers: custom.helpers } : {}) }, tests, o.variants ?? [], engineSink);
        } else if (validateOnly) {
            // A newer application (e.g. created by a spec import) may not have been discovered yet.
            const model = app.model ?? repo.getLatestAppModel(job.projectId);
            const tests: TestToValidate[] = [];
            // Load checks only go to an allowed address that is not a production environment; decided once, before any is run.
            let loadRefusal: string | undefined | null = null;
            for (const id of o.testIds ?? []) {
                const found = repo.getTest(id);
                const t = found && pins ? pins.test(found) : found;
                if (!t || t.projectId !== job.projectId) {
                    ctx.emit({ stage: "validation", kind: "test_missing", level: "warn", message: `Test ${id} no longer exists; skipped` });
                    continue;
                }
                if (isLoadSpec(view(t.spec))) {
                    if (loadRefusal === null) loadRefusal = await loadTargetProblem(repo.db, job.projectId, [app.config.apiBaseUrl ?? o.apiBaseUrl, app.url]);
                    if (loadRefusal) {
                        ctx.emit({ stage: "validation", kind: "load_skipped", level: "warn", message: `${t.testKey}: not run. ${loadRefusal}` });
                        continue;
                    }
                }
                const resolved = resolveRefs(t);
                if (!resolved.ok) {
                    repo.updateTest(t.id, { validationStatus: "FAILED_VALIDATION", reason: sink.mask(`Script could not be rendered: ${resolved.error}`) });
                    continue;
                }
                const meta = t.generationMeta ?? {};
                const endpoint = typeof meta.endpoint === "string" ? model?.apis.find((a) => `${a.method} ${a.path}` === meta.endpoint) : undefined;
                tests.push({
                    handle: { id: t.id, testId: t.testKey },
                    spec: resolved.spec,
                    scenario: (meta.scenario as Scenario | undefined) ?? undefined,
                    endpointDoc: endpoint ? { method: endpoint.method, path: endpoint.path, statuses: endpoint.statuses, requiresAuth: endpoint.requiresAuth, summary: endpoint.summary, spec: endpoint.spec } : undefined,
                    // A test stored for an adapter plug-in framework runs with it (and fails early if it is gone); all others are decided by their kind.
                    ...(isBuiltInAdapterId(t.framework) ? {} : { framework: t.framework }),
                    ...(custom.byTest.has(t.id) ? { custom: custom.byTest.get(t.id)! } : {}),
                });
            }
            // Risky saved tests (validation/risky.ts) run only with the gate, checked now: data changes on, and the project's current
            // authorization for the application's own address, or this server's bench setting on loopback.
            const apiBase = app.config.apiBaseUrl ?? o.apiBaseUrl ?? app.url;
            const gate = riskyGateFor(riskyChecksGateOf(config, deps.hasCurrentAuthorization?.(job.projectId, app.url) ?? false), app.url, apiBase);
            const dataChanges = (o.allowMutatingApiTests ?? (app.config as { allowMutatingApiTests?: boolean }).allowMutatingApiTests) === true;
            const riskyChecks = gate && concurrencyAllowed({ dataChanges, appUrl: apiBase, gate }).allowed ? gate : undefined;
            summary = await runValidationOnly(ctx, { url: app.url, apiBaseUrl: app.config.apiBaseUrl ?? o.apiBaseUrl, ...(riskyChecks ? { riskyChecks } : {}), ...(projectLocale ? { browserLocale: projectLocale } : {}), ...(dataChanges ? { dataChanges } : {}), credentials: app.credentials, roles, mobile: app.config.mobile, model, retryFailures: o.retryFailures, variants: o.variants, dataSets, cleanup, deleteOps: projectDeleteOps(model?.apis), ...(custom.helpers.length ? { helpers: custom.helpers } : {}), ...(o.stopOnFirstFailure ? { stopOnFirstFailure: true } : {}), ...knownBugsOf(repo.db, tests), ...(await siteNotesOf(repo, job.projectId)) }, tests, engineSink);
            // A person's Run of journey tests tells the site memory which journeys have tests that pass (an exploration writes them only).
            if (!abort.signal.aborted && o.useMemory !== false) await noteRunForMemory(repo, sink, { job, url: app.url, tests, secrets: secretValues({ credentials: app.credentials, roles }), emit });
        } else {
            // Creating from a plan the person approved: the plan is read back here, so a missing one fails before anything is touched.
            const fromPlan = o.fromPlan ? await requireStoredPlan(repo, store, o.fromPlan) : undefined;
            const known = await knownRequestOf(repo, job, app, { fromPlan: !!fromPlan, savedSession: !!signIn.savedSession, signal: abort.signal, emit });
            // A rule-based agent's run reads no web page with AI: the project's latest AI reading (site type, journeys) is kept on its model
            // below, so the understanding's journeys and inferred workflows (app-analysis.ts) do not vanish after such a run.
            earlierReading = ruleBasedRun(o.agentId, o.visionChecks) ? readingOf(repo.getLatestAppModel(job.projectId)) : undefined;
            const request: GenerationRequest = {
                ...(o.planOnly ? { planOnly: true } : {}),
                ...(fromPlan ? { plan: fromPlan, excludeIdeas: o.excludeIdeas } : {}),
                // Continuing a stopped exploration or creation (explore-resume.ts): what it had found and made is used, not done again.
                ...(fromPlan && o.carryFrom?.length ? { carry: carriedTests(repo, job.projectId, o.carryFrom) } : {}),
                ...(!fromPlan && o.resumeFrom ? await resumeOf(repo, store, o.resumeFrom, emit) : {}),
                url: app.url,
                // The level's numbers (engine/levels), never below thorough's: a job stored before levels existed runs as thorough.
                level: levelOf(o),
                ...effectiveLimits(o),
                scope: o.scope,
                includePaths: o.includePaths,
                targets: o.targets,
                ...(o.targets?.includes("mobile") && MobileTargetSchema.safeParse(app.config.mobile).success ? { mobile: MobileTargetSchema.parse(app.config.mobile) } : {}),
                allowMutatingApiTests: o.allowMutatingApiTests,
                riskyChecksGate: riskyChecksGateOf(config, deps.hasCurrentAuthorization?.(job.projectId, app.url) ?? false),
                ...(projectLocale ? { browserLocale: projectLocale } : {}),
                openApiUrl: o.openApiUrl,
                // Where the last analysis found the OpenAPI document: tried first, then the usual places (http-reuse.ts). Still fetched and checked.
                openApiHint: await openApiHintOf(repo, job.projectId),
                apiBaseUrl: o.apiBaseUrl,
                ...(o.functionalTests === false ? { functionalTests: false } : {}),
                // Axe, header, layout and timing checks need no AI: a failed reading of the application reduces their coverage, not the run.
                ...(ruleBasedRun(o.agentId, o.visionChecks) ? { aiReadingOptional: true } : {}),
                // Only a job that asked for it (evaluation) runs its new test cases; every other one only writes them.
                ...(o.runTestCases === true ? { runTestCases: true } : {}),
                accessibility: o.accessibility,
                // The Accessibility agent's outcome groups every issue by severity, so its audits keep every rule (Agent Workspace W2b).
                ...(o.agentId === "accessibility" ? { a11yAllRules: true } : {}),
                healthChecks: o.healthChecks,
                securityChecks: o.securityChecks,
                performanceChecks: o.performanceChecks,
                loadChecks: o.loadChecks === true && !(await loadTargetProblem(repo.db, job.projectId, [app.config.apiBaseUrl ?? o.apiBaseUrl, app.url])) ? true : undefined,
                loadBudgets: o.loadBudgets,
                inputChecks: o.inputChecks,
                visionChecks: o.visionChecks,
                contractChecks: o.contractChecks,
                ...(o.apiTests === false ? { apiTests: false } : {}),
                performanceBudgets: o.performanceBudgets,
                visual: o.visual,
                ...(o.localizationChecks === true ? { localizationChecks: true, ...(o.localizationSettings ? { localizationSettings: o.localizationSettings } : {}) } : {}),
                requirements: o.requirementsText ? { name: o.requirementsName ?? "requirements", text: o.requirementsText } : undefined,
                variants: o.variants,
                credentials: app.credentials,
                roles,
                accessChecks: o.accessChecks,
                useMemory: o.useMemory,
                // Notes for the AI, read as they are now (notes-store.ts): never part of the job's stored options.
                ...(await siteNotesOf(repo, job.projectId)),
                // The application's rules and workflows, read as they are now: the plan and the test writers read them.
                ...(await appKnowledgeOf(repo, job.projectId)),
                // Phase 3 (P3-21): explore by objectives in an AI agent project whose "Explore by objectives" switch is on (never saved: on);
                // data operators only with EXPLORE_DATA_OPERATORS=true. On a runner too old for it, explore-dispatch.ts takes it off again
                // and the job says why.
                ...((project) => (project ? objectivesOf({ ...projectSetupOf(project), exploreByObjectives: new AgentInputsStore(repo.db, new SecretBox(config.dataDir, config.SECRET_KEY)).exploreByObjectives(job.projectId) }, config.EXPLORE_DATA_OPERATORS, { agentId: o.agentId, planOnly: o.planOnly }) : {}))(repo.getProject(job.projectId)),
                // What the project's last exploration by objectives explored: the others rank higher ("not explored yet", priority.ts).
                ...(await exploredObjectivesOf(repo, store, job.projectId)),
                ...(o.fullExploration ? { fullExploration: true } : {}),
                // Reuse earlier runs: known pages (the engine uses them only for the same origin) and, for an API-only run (the API agent's): the calls earlier explorations captured, which it tests beside the OpenAPI document's.
                // Both come from the project's shared knowledge for this site and sign-in (knownRequestOf), whoever's runs recorded it.
                ...known,
                ...(o.understandingBaseline ? { pageUnderstanding: false } : {}),
                // "Keep page thumbnails" (Settings → General; never saved means on): a covered thumbnail of each page, kept with this job.
                ...(new AgentInputsStore(repo.db, new SecretBox(config.dataDir, config.SECRET_KEY)).keepThumbnails(job.projectId) ? { pageThumbnails: true } : {}),
                cleanup,
                ...(signIn.savedSession ? { savedSession: signIn.savedSession } : {}),
            };
            // On a platform that runs tests only on runners, the exploration runs on its starter's runner and the AI stays here
            // (explore-dispatch.ts); its model calls and what it saves come back through the explore routes. Elsewhere it runs here.
            summary = onRunner
                ? await exploreOnRunner(onRunner, { deps, job, request, modelName: llm.modelName, frameworkSettings: frameworkSettingsOf(repo, job.projectId), signal: abort.signal, emit })
                : await runGeneration(ctx, request, engineSink);
            // Phone app file checks read the .apk stored here, also when a runner explored (it has only the installed app): into the plan of a
            // plan-only run, or as a test that needs a look when the run created its tests straight away (one from a plan has it from the plan).
            const apkKey = request.mobile?.apkPath ? keyOfStoredFile(store, request.mobile.apkPath, job.projectId) : undefined;
            const explored = summary.plan?.model.mobile ?? summary.model?.mobile;
            if (explored && apkKey && !fromPlan) {
                const found = await appFileChecks(() => store.getBytes(apkKey));
                const phone = summary.plan?.mobile ?? { appPackage: explored.appPackage, appName: explored.appPackage, ideas: [], dropped: [] };
                addAppFileChecks(phone, explored, found);
                if (!summary.plan) {
                    await createQualityTests(ctx, engineSink, phone.quality, { appPackage: explored.appPackage, accessibility: false, summary });
                    if ("problem" in found) emit({ stage: "generation", kind: "app_file_not_checked", level: "warn", message: found.problem });
                }
            }
        }

        // A run that stops at the abort may simply end: a job past its limit is still a failed one, whatever it got done.
        if (overTime) throw new Error(overTime);

        // What the exploration produced is kept before the analysis below runs: a cancel during the analysis ends the job, never this.
        if (summary.plan) await sink.saveTextArtifact(PLAN_ARTIFACT, PLAN_FILE, JSON.stringify(summary.plan));
        // How an objective-driven exploration went (coverage, stop reason, capped action log), for GET …/jobs/:jobId/coverage. Here the
        // engine kept it through the sink when its session ended (RepoSink.saveExploration); a runner's comes back in its summary.
        if (summary.exploration && onRunner) await saveExploration(sink, summary.exploration);
        // C12: which layers the run checked, or why not (the job's "Checked layers"); a runner's comes back in its summary.
        if (summary.layers) await sink.saveTextArtifact("layer-report", "layers.json", JSON.stringify(summary.layers));

        if (summary.model && earlierReading && !readingOf(summary.model)) {
            summary.model = { ...summary.model, ...earlierReading };
            await sink.writes.flush();
            repo.setAppModel(job.applicationId, summary.model);
        }
        if (summary.model) {
            await sink.saveTextArtifact("app-model", "application-model.json", JSON.stringify(summary.model, null, 2));
            // The application understanding is brought up to date from what this exploration saw (app-analysis.ts), under this job's lease,
            // cancel and time limit, with its model client. Its failure is a warning: the exploration itself still counts.
            // A job made from a stored plan explores nothing: there is nothing new for the analysis to read.
            // A rule-based agent's run ends without asking the AI: what the crawl saw is updated, the rest waits for the next run that reads with AI.
            if ((o.mode ?? "generate") === "generate" && !o.fromPlan && !abort.signal.aborted) {
                await sink.writes.flush();
                try {
                    const a = await analyseAfterExploration({ db: repo.db, sql: repo.db.sql, repo, config, store }, job.projectId, { ...(o.understandingBaseline ? { noAi: "the baseline run reads no rules." } : ruleBasedRun(o.agentId, o.visionChecks) ? { leaveAi: true } : ai.blocked ? { noAi: ai.blocked } : { llm }), signal: abort.signal, createdBy: aiOwnerOfJob(o) });
                    if (a.error) emit({ stage: "orchestration", kind: "analysis_failed", level: "warn", message: a.error });
                    // A source that could not be read (in full) is said, whatever else was updated: its rules are missing from what follows.
                    for (const f of a.result?.failed.slice(0, 10) ?? []) emit({ stage: "orchestration", kind: "analysis_source_failed", level: "warn", message: `The ${f.kind} source ${f.ref.slice(0, 200)} was not read in full: ${f.error}` });
                    if (!a.error) emit({ stage: "orchestration", kind: "analysis_done", message: a.result!.changed ? `Application understanding updated (version ${a.result!.version}).` : "Application understanding checked: nothing changed." });
                } catch (e) {
                    emit({ stage: "orchestration", kind: "analysis_failed", level: "warn", message: `The application understanding was not updated: ${e instanceof Error ? e.message : String(e)}` });
                }
                // A person's cancel (or a lost lease) during the analysis ends the job as before. The time limit reached during it only stops
                // the analysis: the exploration finished in time, so its result stands, with a warning.
                if (repo.isCancelRequested(job.id) || leaseLost) {
                    // A cancel asked for while the analysis ran may not have reached the job's signal yet (the lease beat checks every few
                    // seconds): the job ends cancelled either way.
                    if (!abort.signal.aborted) abort.abort();
                    throw new Error(ANALYSIS_STOPPED);
                }
                if (overTime) {
                    emit({ stage: "orchestration", kind: "analysis_over_time", level: "warn", message: ANALYSIS_OVER_TIME });
                    overTime = undefined;
                }
            }
        }

        if (summary.plan) {
            // An exploration that stops at a plan (kept above for the person): say plainly whether there is anything to create.
            const planOpts = planOptionsOf(o, app.credentials);
            const possible = planTotal(planFamilies(summary.plan, planOpts), planOpts.targets);
            if (possible === 0) await finish("FAILED", summary.errors[0] ?? "Nothing to test was found at this address");
            else await finish(summary.errors.length ? "PARTIALLY_COMPLETED" : "COMPLETED", summary.errors.length ? summary.errors.join(" | ").slice(0, 900) : undefined);
            return;
        }
        // A creation that continued a stopped one also ran the tests the stopped one had made (GenerationRequest.carry).
        const total = summary.testsGenerated + (summary.testsCarried ?? 0);
        // Test cases this generation job wrote and did not run (runTestCases not true): still "Not run yet", here or on a runner.
        // So are the scripts a test case's job built and did not run (case-scripts.ts, sheet #27).
        const leftToRun = () => (((o.mode ?? "generate") === "generate" && o.runTestCases !== true) || (o.mode === "plain" && o.plainCaseId) ? repo.listTests(job.projectId, { jobId: job.id, validationStatus: "PENDING" }).length : 0);
        // Which planned journeys became no script, and why (sheet row 34.6), for the run view.
        await sink.writes.flush();
        const journeys = journeyOutcomes(repo, job.id, (t) => sink.mask(t));
        if (journeys) storeJourneyOutcomes(repo, job.id, journeys);
        if (total === 0 && o.localizationChecks === true && (o.mode ?? "generate") === "generate") {
            // A Localization run makes no test: it ends by what its saved report says (agent-outcomes/localization.ts).
            const end = await localizationRunEnd({ sql: repo.db.sql, store, repo }, job, summary.errors);
            await finish(end.status, end.error);
        } else if (total === 0) {
            await finish("FAILED", allJourneysFailed(journeys) ?? summary.errors[0] ?? (o.mode === "variants" ? "None of the selected tests can be checked on other browsers" : validateOnly ? "No executable tests to validate" : "No tests could be generated for this application"));
        } else if (summary.testsValidated + leftToRun() === total && summary.errors.length === 0) {
            // A stage that errored (e.g. no LLM for web planning) means part of the job did not run:
            // never report COMPLETED then, even if every test that *was* produced validated. Test cases left for the person to run
            // (runTestCases false) were never meant to run here: they do not make it partial.
            await finish("COMPLETED");
        } else {
            const note = summary.errors.length ? summary.errors.join(" | ").slice(0, 900) : partialNote(summary, total, ruleBasedRun(o.agentId, o.visionChecks));
            await finish("PARTIALLY_COMPLETED", note);
        }
    } catch (err) {
        // A runner whose calls were refused because the person stopped the job (agent-services.ts exploreTask) may end its task before the
        // lease beat aborts the job: that is the stop too.
        const cancelled = (abort.signal.aborted || err instanceof RunnerAgentError) && repo.isCancelRequested(job.id);
        const msg = cancelled ? "Cancelled" : (overTime ?? (err instanceof Error ? err.message : String(err)));
        emit({ stage: "orchestration", kind: cancelled ? "job_cancelled" : "job_failed", level: cancelled ? "warn" : "error", message: msg });
        // A browser or network failure after a ready preflight is the computer's, never the application's: said so, with its details.
        const infra = cancelled ? undefined : infraFailureEvent(msg);
        if (infra) emit(infra);
        // The job's writes so far, this event included, are stored before any test is put back or the status changes.
        await sink.writes.flush();
        if (!leaseLost) {
            if (repo.ownsJob(job.id, owner)) {
                if (cancelled) {
                    // A cancel is not a verdict on any test: the ones that did not get to run go back to what they were (status, reason, history).
                    await sink.restoreInterrupted();
                    // Told before finish() sets the status: a live view stops reading at the status (stream/core.ts).
                    const facts = cancelSummary({ ...(repo.getJob(job.id) ?? job), status: "FAILED", error: msg });
                    if (facts) emit({ stage: "orchestration", kind: "cancel_summary", message: facts.note, data: { planned: facts.planned, ran: facts.ran, notRun: facts.notRun } });
                } else if (validateOnly && err instanceof RunnerAgentError) {
                    // The runner, not a test, failed (it stopped answering, could not start, refused): no test gets a verdict from that.
                    // Tests that had no result yet go back to what they were, as on a cancel, and the run says why (runner-agent.md).
                    const restored = await sink.restoreInterrupted();
                    if (restored) emit({ stage: "orchestration", kind: "runner_failed_tests_restored", level: "warn", message: `The runner could not finish this run, so ${restored === 1 ? "one test that had no result yet is" : `${restored} tests that had no result yet are`} back to what ${restored === 1 ? "it was" : "they were"}. Tests that finished keep their result.` });
                    await sink.writes.flush();
                } else if (validateOnly) {
                    // Tests this job had started must not stay VALIDATING forever (runs that finished were recorded).
                    repo.resetValidatingTests(o.testIds ?? [], "FAILED_VALIDATION", sink.mask(`Validation interrupted: ${msg}`));
                }
                // The stage that was going failed with the run: a finished run never shows a stage as still running (sheet 34.3, 35.4).
                if (!cancelled && repo.ownsJob(job.id, owner)) for (const ph of PHASES) if (repo.getJob(job.id)?.progress[ph] === "running") repo.setPhase(job.id, ph, "failed");
                // A failed run's AI calls are still spent: its tokens are kept on the job, as a finished run's are (MM-LIVE B11).
                const used = jl?.llm.usage;
                if (used && (used.inputTokens || used.outputTokens)) await sink.counters({ llmInputTokens: used.inputTokens, llmOutputTokens: used.outputTokens });
            }
            await finish("FAILED", msg);
        }
    } finally {
        unhook();
        clearInterval(ticker);
        stopDeadline?.();
        // Nothing about the Explorer view outlives its job.
        frameHub.drop(job.id);
        jl?.meter?.finish();
        // Writes still waiting (a lease lost, an early return) are stored before the finished-job hook reads the job.
        await sink.writes.flush();
        // Each execution names the test version it ran (review-store.ts).
        try {
            new ReviewStore(repo.db).finishRun(job.id);
        } catch (e) {
            console.warn(`[job ${job.id.slice(0, 8)}] could not record the test versions this run ran: ${e instanceof Error ? e.message : String(e)}`);
        }
        // A test case's job (case-scripts.ts): its test becomes the case's script, and the next case's job starts.
        if (o.mode === "plain" && o.plainCaseId) {
            try {
                await afterCaseJob(repo, job);
            } catch (e) {
                console.warn(`[job ${job.id.slice(0, 8)}] could not link the test script to its test case or start the next one: ${e instanceof Error ? e.message : String(e)}`);
            }
        }
        await fs.rm(jobScratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
        await cleanScratch(config.scratchDir, repo).catch(() => undefined);
        await notifyFinished(deps, job.id);
    }
}

/** The project's framework settings, sent with an exploration to its runner (applied there as for a run). Unreadable: none. */
function frameworkSettingsOf(repo: Repo, projectId: string): unknown {
    try {
        return new FrameworkSettingsStore(repo.db).get(projectId);
    } catch {
        return undefined;
    }
}

/** The sink's fire-and-forget calls (nobody waits for them): once the job is handed over they are dropped. */
const SINK_EVENTS = new Set<PropertyKey>(["event", "agentAction"]);

/**
 * The job's sink as the engine sees it, for the hand-over (runner-handover.ts): while `closed()` is false every call goes straight to the
 * sink, and one that returns a promise is in `going` until it settles; once it is true a call makes no write at all: an event is dropped,
 * any other call returns a promise that never settles, so that part of the job stops right there while the process stops.
 */
export function fenceSink<T extends object>(sink: T, closed: () => boolean, going: Set<Promise<unknown>>): T {
    return new Proxy(sink, {
        get(target, prop, receiver) {
            const v = Reflect.get(target, prop, receiver) as unknown;
            if (typeof v !== "function") return v;
            return (...args: unknown[]) => {
                if (closed()) return SINK_EVENTS.has(prop) ? undefined : new Promise<never>(() => undefined);
                const r = (v as (...a: unknown[]) => unknown).apply(target, args);
                if (r && typeof (r as { then?: unknown }).then === "function") {
                    const p = Promise.resolve(r);
                    going.add(p);
                    const done = () => void going.delete(p);
                    void p.then(done, done);
                }
                return r;
            };
        },
    });
}

/** Run the finished-job hook for a job that reached a terminal state (not one another worker now owns). */
async function notifyFinished(deps: RunnerDeps, jobId: string): Promise<void> {
    if (!deps.onJobFinished) return;
    try {
        const done = deps.repo.getJob(jobId);
        if (done && TERMINAL_STATES.includes(done.status)) await deps.onJobFinished(done);
    } catch (err) {
        console.error(`[job ${jobId.slice(0, 8)}] finished-job hook failed:`, err);
    }
}

/**
 * Remove scratch folders older than an hour: a job's own (`job-<id>`, left by a job that never reached its end, such as a crash) and run
 * folders made outside a job (`run-<time>-<id>`). Concurrent jobs keep theirs: a run folder is written to as it goes, and a job folder
 * of a job `repo` knows is still going is kept however old it is. Run when a job ends and when a worker starts.
 */
export async function cleanScratch(dir: string, repo: Pick<Repo, "getJob">): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
        if (!e.isDirectory() || !/^(?:run|job)-/.test(e.name)) continue;
        const job = e.name.startsWith("job-") ? repo.getJob(e.name.slice(4)) : undefined;
        if (job && !TERMINAL_STATES.includes(job.status)) continue;
        const full = path.join(dir, e.name);
        const st = await fs.stat(full).catch(() => null);
        if (st && Date.now() - st.mtimeMs > 60 * 60_000) await fs.rm(full, { recursive: true, force: true });
    }
    // Blocked authoring traces: the same hour, and a cap on their total size.
    await pruneAuthoringTraces(dir);
}

/** The checkpoint a stopped exploration kept, for the job that continues it; without one it starts from the beginning and says so. */
/** After a Run: each journey test that ran in it, passed or failed, goes into the site memory (memory-store.ts noteRunInMemory). Never fails the Run. */
async function noteRunForMemory(
    repo: Repo,
    sink: { writes: { flush(): Promise<void> } },
    o: { job: JobRow; url: string; tests: Array<{ handle: { id: string }; scenario?: Scenario }>; secrets: string[]; emit: (e: EngineEvent) => void },
): Promise<void> {
    try {
        const journeyTests = o.tests.filter((t) => t.scenario?.title);
        if (!journeyTests.length) return;
        await sink.writes.flush();
        const ran = new Set(repo.db.all<{ id: string }>("SELECT DISTINCT test_case_id AS id FROM test_executions WHERE job_id = ?", o.job.id).map((r) => r.id));
        const results: RunJourneyResult[] = [];
        for (const t of journeyTests) {
            if (!ran.has(t.handle.id)) continue;
            const status = repo.getTest(t.handle.id)?.validationStatus;
            if (status !== "VALIDATED" && status !== "FAILED_VALIDATION") continue;
            results.push({ title: t.scenario!.title, ...(t.scenario!.journey ? { journey: t.scenario!.journey } : {}), startPath: t.scenario!.startPath, passed: status === "VALIDATED" });
        }
        const noted = noteRunInMemory(repo.db, { projectId: o.job.projectId, origin: new URL(o.url).origin, jobId: o.job.id, results, secrets: o.secrets });
        if (noted && (noted.validated || noted.noLonger)) {
            o.emit({ stage: "validation", kind: "memory_run_noted", message: `Site memory updated from this run: ${noted.validated} journey test${noted.validated === 1 ? "" : "s"} now known to pass${noted.noLonger ? `, ${noted.noLonger} no longer` : ""}.`, data: { ...noted } });
        }
    } catch (e) {
        o.emit({ stage: "validation", kind: "memory_warning", level: "warn", message: `What this run showed about the journeys could not be remembered (${e instanceof Error ? e.message : String(e)}).` });
    }
}

/**
 * What an exploration starts from (Phase 1 §6): the pages and captured calls any member's runs recorded in the project's shared knowledge
 * (knowledge-store.ts) for this site and the sign-in this run uses; with no rows (never written, or forgotten) it starts from scratch. Every
 * agent's run reads the same structure; its own checks (axe, timings, viewports, access checks) still run fresh in the engine. A run that
 * crawls the site first takes the discovery claim (knowledge-claim.ts): a second one waits for the first, then reuses what it recorded.
 */
async function knownRequestOf(repo: Repo, job: JobRow, app: { url: string; credentials?: { username?: string } }, x: { fromPlan: boolean; savedSession: boolean; signal: AbortSignal; emit: (e: EngineEvent) => void }): Promise<Pick<GenerationRequest, "knownPages" | "knownApis">> {
    const o = job.options;
    // A phone-only project may have no address: no site knowledge to read or claim.
    const origin = app.url ? new URL(app.url).origin : "";
    const username = app.credentials?.username;
    const access = accessContextOf(job.projectId, { signedIn: x.savedSession || !!username, ...(username ? { username } : {}), savedSession: x.savedSession });
    if (origin && !x.fromPlan && o.targets?.includes("web")) await claimDiscovery(repo.db.sql, { projectId: job.projectId, key: discoveryClaimKey(origin, access), jobId: job.id, signal: x.signal, emit: x.emit });
    const knowledge = new KnowledgeStore(repo.db.sql);
    // The API-only fallback only while the project has no knowledge at all: rows of another sign-in are never stood in for by the model.
    const empty = async () => !(await knowledge.any(job.projectId));
    const out: Pick<GenerationRequest, "knownPages" | "knownApis"> = {};
    if (!x.fromPlan && !o.resumeFrom && !o.fullExploration && o.useMemory !== false && !o.understandingBaseline) {
        // No fallback to the latest model: after "Forget what we learned" it would bring back the forgotten pages and their probe results.
        const knownPages = await knowledge.knownPages(job.projectId, origin, access);
        if (knownPages) out.knownPages = knownPages;
        // N2: the stored pages this run does not take as they were, and why (a refresh someone asked for is told apart from age or a new reader).
        const stale = origin ? await knowledge.staleOf(job.projectId, origin, access) : undefined;
        if (stale) x.emit({ stage: "discovery", kind: KNOWLEDGE_STALE, message: staleLine(stale), data: { ...stale } });
    }
    if (!x.fromPlan && !o.resumeFrom && o.targets?.includes("api") && !o.targets.includes("web")) {
        const knownApis = (await knowledge.knownApis(job.projectId, origin, access)) ?? ((await empty()) ? knownApisOf(repo.getLatestAppModel(job.projectId)) : undefined);
        if (knownApis) out.knownApis = knownApis;
    }
    return out;
}

/** One sentence for knowledge_stale: how many stored pages this run does not take as they were, by reason. */
export function staleLine(s: KnowledgeStaleData): string {
    const why: Record<StaleKind, string> = { refresh: "a refresh was asked for", notSeen: "they were not seen for a while", detector: "an older page reader read them", gone: "they no longer opened", refused: "they were refused for this sign-in" };
    const parts = STALE_KINDS.filter((k) => s.reasons[k] > 0).map((k) => `${s.reasons[k]} because ${why[k]}`);
    return `${s.pages} stored ${s.pages === 1 ? "page is not taken as it was" : "pages are not taken as they were"} this run: ${parts.join(", ")}.`;
}

async function resumeOf(repo: Repo, store: ArtifactStore, stoppedJobId: string, emit: (e: EngineEvent) => void): Promise<{ resume?: ExploreCheckpoint }> {
    const checkpoint = await loadCheckpoint(repo, store, stoppedJobId);
    if (checkpoint) return { resume: checkpoint };
    emit({ stage: "discovery", kind: "resume_from_start", message: "The earlier run was still crawling the application, and a half-finished crawl is not kept, so it starts again from the beginning." });
    return {};
}
