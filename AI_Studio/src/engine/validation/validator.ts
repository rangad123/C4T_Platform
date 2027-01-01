/**
 * Validation loop:  render → run → pass? → VALIDATED
 *                               └ fail → analyse → (fixable) regenerate → re-run … up to N attempts
 *
 * A test only becomes VALIDATED if the rendered script really executed and passed under Playwright.
 *   VALIDATED          passed when executed
 *   NEEDS_REVIEW       failure is (or may be) a real application defect — a human should look
 *   FAILED_VALIDATION  could not be made to pass (environment problem, unfixable, attempts exhausted)
 */
import { DOCUMENT_DISAGREES, documentedCallerStatus, documentedRefusal } from "../api/documented-status.js";
import { STANDARD_RULES } from "../api/stated-source.js";
import { OPEN_WITHOUT_CREDENTIALS, unstatedTypeAccepted } from "../api/test-specs.js";
import { endsSession, endsSharedSession, RISKY_SKIPPED, riskyKindOf, SESSION_END_SKIPPED } from "./risky.js";
import { RELATION_FAILURE_PREFIX } from "./relation.js";

import { captchaFinding, captchaOnOwnPage, savedSignInRanOutIn } from "../auth/captcha-run.js";
import type { Browser } from "playwright";
import { mapLanes, type EngineContext } from "../context.js";
import { runInLanes, testAccountLanes } from "./lanes.js";
import { LlmNotConfiguredError } from "../llm/provider.js";
import { isBudgetExceeded } from "../llm/usage.js";
import { deleteOperationsOfSpec, mergeOperations, runTagOf, withFreshRunTag } from "../cleanup/helper.js";
import { makeRunTag } from "../testdata/generate.js";
import type { FinishedItem } from "../cleanup/ledger.js";
import { CleanupCollector, finishCleanup } from "../cleanup/run.js";
import type { Framework, RenderContext, RenderedScript } from "../generators/index.js";
import { groupByRuntime, localExecutor, renderWithAdapter, type ScriptExecutor } from "../frameworks/index.js";
import type { Scenario, TestSpec } from "../spec/schema.js";
import { hasValidationSteps, VALIDATION_STEPS_SKIPPED, withoutValidationSteps } from "./layers.js";
import type { AppModel } from "../understanding/app-model.js";
import { a11yFinding, notReachedReason } from "../a11y/specs.js";
import { contractFinding } from "../contracts/specs.js";
import { healthFinding } from "../health/specs.js";
import { accessFinding } from "../identity/access.js";
import { switchableAccounts } from "../identity/role-differences.js";
import { signInFailure } from "../identity/signed-in.js";
import { inputFinding } from "../inputs/specs.js";
import { latencyFinding } from "../performance/latency.js";
import { isLoadSpec, loadFinding } from "../performance/load.js";
import { isTimingSpec, performanceFinding } from "../performance/specs.js";
import { securityFinding } from "../security/specs.js";
import { applyVisionJudgement } from "../vision/judge.js";
import { isVisionFailure, visionFinding, visionUnavailable } from "../vision/specs.js";
import { isMissingBaseline, visualFinding } from "../visual/baseline.js";
import { proposeHeal, type HealResult } from "../healing/heal.js";
import { phoneRepairTarget, proposePhoneRepair } from "../mobile/repair/phone-repair.js";
import { phoneQualityFinding } from "../mobile/quality/findings.js";
import { repairApi, repairWeb } from "./repair.js";
import { sameValueAs } from "./same-value.js";
import type { KnowledgeRule } from "../planning/planner.js";
import { repairWithoutAi } from "./det-repair.js";
import { testStepFault } from "./test-fault.js";
import { deterministicRepairOn } from "../llm/without-ai.js";
import type { MobileRunEnv } from "./mobile-runner.js";
import type { IosRunEnv } from "../mobile/ios-runner.js";
import { API_NOT_SIGNED_IN, apiTokenNeeded, apiTokenRefused, apiTokenStoppedReason, tokenServedCalls, MISSING_API_TOKEN_REASON, missingApiTokenReason, SESSION_REFUSED_REASON } from "../evidence/failure-facts.js";
import { hostOf, runStepRequests, secretsOfRun } from "../evidence/model.js";
import { KNOWN_BUG_FIXED, markUnfinishedAsNotRun, parseAttemptNote, type FreshAccount, type RunEnv, type ScriptInput, type ScriptRun } from "./runner.js";
import { writtenOnFreshAccount } from "../explore/clean-account.js";
// A phone run the phone itself could not carry out (device/infra.ts): said plainly, never a failing test of the app, never repaired.
import { isPhoneInfrastructure } from "../mobile/device/infra.js";

/** How a failed database check starts (database/checks.ts DB_CHECK_HELPER_SOURCE). */
const DB_FAILURE_PREFIX = "Database check failed";

export type ValidationStatus = "VALIDATED" | "FAILED_VALIDATION" | "NEEDS_REVIEW";

export interface TestUnderValidation {
    spec: TestSpec;
    framework: Framework;
    scenario?: Scenario;
    /** The scenario's rules (stated by a source or confirmed by a person): a repair keeps checking them. */
    rules?: KnowledgeRule[];
    /** The ids of the job's requirements: a repair decides what is stated the way the author did (author.ts statedSource). */
    requirementIds?: readonly string[];
    /** OpenAPI/observed-endpoint description handed to the API repair prompt. */
    endpointDoc?: unknown;
    /** Approved baseline screenshots (visual tests). Absent on a test's first validation. */
    baselines?: Array<{ name: string; path: string }>;
    /** A hand-written test: this script runs as it is. It is never re-rendered from the spec, repaired or healed. */
    custom?: { filename: string; content: string };
}

export interface ValidationOutcome {
    /** NOT_RUN: the job was cancelled before this test finished. It has no result, and nothing about the test is to change. */
    status: ValidationStatus | "NOT_RUN";
    reason?: string;
    spec: TestSpec;
    script: RenderedScript;
    attempts: number;
    lastRun: ScriptRun;
}

/** An outcome that is a result: the test ran. */
export type FinishedOutcome = ValidationOutcome & { status: ValidationStatus };

export interface ValidationHooks {
    /** Called after every execution (including repaired re-runs). */
    onAttempt(t: TestUnderValidation, attempt: number, script: RenderedScript, run: ScriptRun): Promise<void>;
    /** Called when a repair produced a new spec version. */
    onRepaired?(t: TestUnderValidation, spec: TestSpec, reason: string): Promise<void>;
    onFinal(t: TestUnderValidation, outcome: FinishedOutcome): Promise<void>;
    /** Called instead of onFinal for a test the job was cancelled before it could finish: put back whatever it was before the run. */
    onNotRun?(t: TestUnderValidation): void | Promise<void>;
    /** Called when a visual test's first run captured baseline screenshots; persist them. */
    onNewBaselines?(t: TestUnderValidation, files: Array<{ name: string; path: string }>): Promise<void>;
    /**
     * Called after a web test that did not pass was recorded, with the outcome of the locator-healing analysis: a proposal when
     * its element is missing and exactly one clear replacement exists, otherwise "none". Suggestions only; nothing is changed.
     * Present only where proposals are stored.
     */
    onHealing?(t: TestUnderValidation, result: HealResult): Promise<void>;
    /** Called once, after every test is done, with the ledger of records the tests created and what became of each (see ../cleanup/run.ts). Only when records were created. */
    onCleanup?(items: FinishedItem[]): void | Promise<void>;
}

/** Said on a failed run of an approved test whose repair was saved instead of run. */
export const REPAIR_WAITS_FOR_REVIEW = "A repair was saved as a new version for review. It was not run: only approved versions run.";

export interface ValidationDeps {
    /** Needed only to repair web tests; a mobile-only batch runs without a browser. */
    browser?: Browser;
    /** false: the runs record no video (verification attempts, spec Q6; ExecutionOptions.video). Unset: recorded as before. */
    video?: false;
    scratchDir: string;
    env: RunEnv;
    render: RenderContext;
    model: AppModel;
    maxRepairAttempts: number;
    /**
     * Runs of tests a person already approved: a repair is kept as a new version for review and is never run here (only approved versions run).
     * The run's failure stands as it is. Repairs that need test runs to find (det-repair.ts) are not tried.
     */
    repairsAreDrafts?: boolean;
    workers: number;
    /**
     * A new authored web test that is about to be reported as not validated runs once more first, so the reason says whether it is
     * flaky ("passed 1 of 2 runs") or broken ("fails every time at ..."), with a healing candidate when one exists. Default off.
     */
    confirmFailures?: boolean;
    /**
     * A new authored web test that passed runs this many times more before it is VALIDATED (the level's repeatPasses); any failure
     * among them makes it flaky. Default 0.
     */
    repeatPasses?: number;
    /** The project allows tests that change data: a web repair may place orders and pay with test data, as the test writer could (row 206). */
    allowPurchases?: boolean;
    /** Re-run a failing script this many times before analysing/repairing it (scheduled runs). Default 0. */
    retryFailures?: number;
    /** Where Taqwright (mobile) scripts run. Absent: such scripts report an error instead of running. */
    mobile?: MobileRunEnv;
    /** Where iOS (taqwright-ios) scripts run. Absent: such scripts report an error instead of running. */
    ios?: IosRunEnv;
    /** Where scripts run. Default: the job's executor (`ctx.executor`), else this machine. */
    executor?: ScriptExecutor;
    /**
     * Test-data cleanup: set it and the scripts only write down the records they create; after the last test the platform removes them
     * (or, with enabled=false, only lists them). Unset: scripts clean up after themselves, as a downloaded script does.
     */
    cleanup?: { enabled: boolean; /** Outbound guard for every DELETE (the platform passes assertAllowedTarget). */ guard?: (url: string) => Promise<void>; fetch?: typeof fetch; /** Set by validateBatch. */ collect?: (testId: string, run: ScriptRun) => void };
    /** Shared helper modules the hand-written tests of this batch import (./helpers/<name>). */
    helpers?: Array<{ name: string; content: string }>;
    /**
     * Tests that sign in as the same account share its state on the server (cart, discount, profile), so they run one at a time, first
     * runs, re-runs and repairs alike (testAccountLane); signed-out tests and other accounts' tests run beside them, up to `workers`.
     * On unless set to false (then every test may run at once).
     */
    accountLanes?: boolean;
    /**
     * A test written as a newly registered account (row 235, explore/clean-account.ts writtenOnFreshAccount) runs as one again: each of
     * its runs signs in as an account registered just before it through this sign-up page, as verification attempts do. Otherwise it
     * would check, on the shared account, what it found on an empty one. Set only where the project allows tests that change data.
     * Unset, or when no account can be made: the shared account, and the run's note says why.
     */
    freshAccount?: FreshAccount;
}

/**
 * Run scripts with the runner their framework needs; results come back in input order. Scripts whose adapters share a runtime
 * (Playwright web and API) go out as one batch; batches run in adapter registration order (web first, then mobile), through the executor.
 */
async function execute(ctx: EngineContext, deps: ValidationDeps, items: Array<ScriptInput & { framework: Framework }>, workers: number, fresh?: ReadonlySet<string>): Promise<ScriptRun[]> {
    const own = deps.freshAccount && fresh?.size ? items.map((x, i) => (fresh.has(x.testId) ? i : -1)).filter((i) => i >= 0) : [];
    if (own.length) {
        const out: ScriptRun[] = new Array(items.length);
        const rest = items.map((_, i) => i).filter((i) => !own.includes(i));
        if (rest.length) (await execute(ctx, deps, rest.map((i) => items[i]!), workers)).forEach((r, k) => (out[rest[k]!] = r));
        (await freshRuns(ctx, deps, own.map((i) => items[i]!), workers)).forEach((r, k) => (out[own[k]!] = r));
        return out;
    }
    return executeAs(ctx, deps, items, workers);
}

/**
 * The runs of tests written as a newly registered account, each signed in as a new one (ValidationDeps.freshAccount). One at a time, so
 * each run registers its own. A machine that cannot do this (a runner older than verification attempts) runs them on the shared
 * account instead, and the note says so.
 */
async function freshRuns(ctx: EngineContext, deps: ValidationDeps, items: Array<ScriptInput & { framework: Framework }>, workers: number): Promise<ScriptRun[]> {
    const out: ScriptRun[] = [];
    for (const item of items) {
        let runs: ScriptRun[];
        try {
            runs = await executeAs(ctx, deps, [item], workers, { attempts: 1, freshAccount: deps.freshAccount! });
        } catch (err) {
            if (ctx.signal?.aborted) throw err;
            const why = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 300);
            runs = (await executeAs(ctx, deps, [item], workers)).map((r) => ({ ...r, notes: [`On the shared test account: a newly registered account could not be used (${why})`, ...(r.notes ?? [])] }));
        }
        // The attempt's own note ("Attempt 1 of 1 (clean state): ...") read as the account the run signed in as.
        out.push(...runs.map((r) => {
            const a = parseAttemptNote(r.notes?.[0]);
            return a ? { ...r, notes: [a.clean ? "Signed in as a newly registered account, as the test was written" : `Not on a newly registered account: ${a.note}`, ...(r.notes ?? []).slice(1)] } : r;
        }));
    }
    return out;
}

async function executeAs(ctx: EngineContext, deps: ValidationDeps, items: Array<ScriptInput & { framework: Framework }>, workers: number, account?: { attempts: 1; freshAccount: FreshAccount }): Promise<ScriptRun[]> {
    const out: ScriptRun[] = new Array(items.length);
    const executor = deps.executor ?? ctx.executor ?? localExecutor;
    for (const { adapter, entries } of groupByRuntime(items, (item) => item.framework)) {
        const group = entries.map(({ item, index }) => ({ item, i: index }));
        // `run` is what Playwright-style frameworks read, `mobile` what device frameworks read; each adapter ignores the other.
        const env = { run: deps.cleanup && adapter.traits.cleanupLedger ? { ...deps.env, cleanup: deps.cleanup.enabled ? ("platform" as const) : ("off" as const) } : deps.env, mobile: deps.mobile, ...(deps.ios ? { ios: deps.ios } : {}) };
        let runs: ScriptRun[];
        try {
            runs = await executor.execute(adapter.id, { scratchDir: deps.scratchDir, scripts: group.map(({ item }) => item), ...(deps.helpers?.length && group.some(({ item }) => item.custom) ? { helpers: deps.helpers } : {}) }, env, { workers, signal: ctx.signal, ...(deps.video === false ? { video: false as const } : {}), ...(account ?? {}) });
        } catch (err) {
            // A cancelled job: whatever was on its way has no result. That is "not run", not a failure of any test.
            if (!ctx.signal?.aborted) throw err;
            runs = group.map(({ item }): ScriptRun => ({ testId: item.testId, status: "error", durationMs: 0, error: "The run was cancelled before this test finished.", failedStepIndex: -1, steps: [], artifacts: [], responses: [] }));
        }
        markUnfinishedAsNotRun(runs, ctx.signal);
        group.forEach(({ i }, k) => (out[i] = runs[k]!));
        if (adapter.traits.cleanupLedger && deps.cleanup?.collect) group.forEach(({ item }, k) => deps.cleanup!.collect!(item.testId, runs[k]!));
        // AI judgement of the screenshots of `looksRight` steps is folded into the run here, so recording, classification, severity
        // and retries all see one picture. Only runs that carry such screenshots cost anything (see ../vision/judge.ts).
        if (adapter.traits.visionJudgement) for (const { i } of group) await applyVisionJudgement(ctx, deps.browser, out[i]!);
    }
    return out;
}

export async function validateBatch(
    ctx: EngineContext,
    deps: ValidationDeps,
    tests: TestUnderValidation[],
    hooks: ValidationHooks,
): Promise<ValidationOutcome[]> {
    // Timing tests (page speed, API latency, load) run alone, one at a time after the rest: browsers and requests beside them would
    // slow their numbers. Their re-runs stay inside that pass too.
    const timed = tests.filter((t) => isTimingSpec(t.spec));
    if (timed.length && (timed.length < tests.length || deps.workers > 1)) {
        const rest = tests.filter((t) => !isTimingSpec(t.spec));
        const others = rest.length ? await validateBatch(ctx, deps, rest, hooks) : [];
        ctx.emit({ stage: "validation", kind: "timing_alone", message: `${timed.length} speed test${timed.length === 1 ? "" : "s"} run one at a time, with no other test running, so their timings are not slowed` });
        const alone = await validateBatch(ctx, { ...deps, workers: 1 }, timed, hooks);
        return tests.map((t) => (isTimingSpec(t.spec) ? alone.shift()! : others.shift()!));
    }
    const current = tests.map((t) => ({ ...t }));
    // An older runner: the tests go without the steps it does not understand (the spec is kept as it is), and the run says so once.
    const older = (deps.executor ?? ctx.executor)?.validationSteps === false;
    const render = (spec: TestSpec, framework: Framework, runTag = deps.render.runTag) => renderWithAdapter(older ? withoutValidationSteps(spec) : spec, framework, { ...deps.render, runTag });
    if (older && current.some((t) => !t.custom && hasValidationSteps(t.spec))) ctx.emit({ stage: "validation", kind: "validation_steps_skipped", level: "warn", message: VALIDATION_STEPS_SKIPPED });
    const scripts = current.map((t) => (t.custom ? { framework: t.framework, filename: t.custom.filename, content: t.custom.content, language: "typescript" as const } : render(t.spec, t.framework)));
    /**
     * What goes to the runner for a test: a hand-written script is marked so the machine can refuse or check it, and types a new run tag
     * on each run, as a generated one does (withFreshRunTag).
     */
    const input = (t: TestUnderValidation, s: { filename: string; content: string }) => ({ testId: t.spec.testId, filename: s.filename, content: t.custom ? withFreshRunTag(s.content, runTagOf(t.spec), makeRunTag()) : s.content, baselines: t.baselines, framework: t.framework, ...(t.custom ? { custom: true } : {}) });
    // Records data-changing API tests create are collected from every run (repairs and retries included) and removed at the end.
    const collector = deps.cleanup ? new CleanupCollector(mergeOperations(deps.render.deleteOps, ...current.map((t) => deleteOperationsOfSpec(t.spec)))) : undefined;
    if (collector && deps.cleanup) deps = { ...deps, cleanup: { ...deps.cleanup, collect: (testId, run) => { const t = current.find((c) => c.spec.testId === testId); if (t) collector.addRun(t.spec, run); } } };

    ctx.emit({ stage: "validation", kind: "validation_started", message: `Executing ${tests.length} generated scripts` });
    const inputs = scripts.map((s, i) => input(current[i]!, s));
    const mainAccount = Boolean(deps.env.credentials || deps.env.apiToken || deps.env.apiAuthHeader || deps.env.storageState);
    const lanes = deps.accountLanes === false ? current.map(() => undefined) : testAccountLanes(current, mainAccount);
    const fresh = new Set(current.filter((t) => !t.custom && writtenOnFreshAccount(t.spec)).map((t) => t.spec.testId));
    const firstRuns = await runInLanes(inputs, lanes, deps.workers, (batch) => execute(ctx, deps, batch, deps.workers, fresh), (shared) =>
        ctx.emit({ stage: "validation", kind: "account_lanes", message: `${shared} tests that sign in as the same account run one at a time` }),
        (deps.executor ?? ctx.executor)?.keepsLanes === true,
    );

    // The shared token refused part way through (N2D: a sign-out revoked it): one cause for every test it was refused for, said once, and
    // none of them repaired. Only once the same token served another test of the run, so a token bad from the start reads as it did.
    const served = tokenServedCalls(current.map((t, i) => ({ spec: t.spec, run: firstRuns[i]! })));
    const tokenRefused = (t: TestUnderValidation, run: ScriptRun) => apiTokenRefused(t.spec, run, { apiToken: deps.env.apiToken, apiAuthHeader: deps.env.apiAuthHeader }, served);
    const refusedCount = current.filter((t, i) => tokenRefused(t, firstRuns[i]!)).length;
    // A passive security check never sends the token (generators/api.ts), so its pass says nothing about it.
    const tokenServed = current.some((t, i) => t.spec.kind === "api" && t.spec.source.origin !== "security-check" && firstRuns[i]!.status === "passed" && t.spec.steps.some((s) => s.action === "request" && s.auth !== "none"));
    const tokenStopped = refusedCount >= 2 && tokenServed && (deps.env.apiToken || deps.env.apiAuthHeader) ? apiTokenStoppedReason(refusedCount, current.filter((t) => t.spec.steps.some((s) => s.action === "request" && endsSession(s.method, s.path))).map((t) => t.spec.testId)) : undefined;
    if (refusedCount) ctx.emit({ stage: "validation", kind: "api_token_refused", level: "warn", message: tokenStopped ?? `The application answered 401 (not signed in) to the project's API token in ${refusedCount} API ${refusedCount === 1 ? "test" : "tests"}. If no protected call accepts the token, it is wrong or has run out: save a new one, then run again.` });
    const notSignedIn = firstRuns.flatMap((r) => r.notes ?? []).find((n) => n.startsWith(API_NOT_SIGNED_IN));
    if (notSignedIn) ctx.emit({ stage: "validation", kind: "api_sign_in_failed", level: "warn", message: notSignedIn });

    /**
     * Another run of one script (of `spec`, the test's own unless a repair tries another). Undefined when the job was cancelled before it
     * gave a result (the run before it then stands). A test that makes records types a run tag of its own each time, as its repeats do:
     * the tag of the run before it would meet "already exists" (a sign-up that registered before its last check failed).
     */
    const runAgain = async (t: TestUnderValidation, script: { filename: string; content: string }, spec: TestSpec = t.spec): Promise<ScriptRun | undefined> => {
        const own = !t.custom && runTagOf(spec) ? render(spec, t.framework, makeRunTag()) : script;
        const [next] = (await execute(ctx, deps, [input(t, own)], 1, fresh)) as [ScriptRun];
        return next.notRun ? undefined : next;
    };
    /** A test that ran and failed, whose repair or re-run the cancel cut off: the failure it had stays, with the reason said. */
    const cancelledOutcome = (t: TestUnderValidation, script: RenderedScript, run: ScriptRun, attempt: number): FinishedOutcome => ({ status: "FAILED_VALIDATION", reason: `${summarise(run)} (repair skipped: job cancelled)`, spec: t.spec, script, attempts: attempt, lastRun: run });
    /** A test the cancel arrived before: no result, no record; whatever it was before the run is put back. */
    const notRun = async (t: TestUnderValidation, script: RenderedScript, run: ScriptRun): Promise<ValidationOutcome> => {
        await hooks.onNotRun?.(t);
        return { status: "NOT_RUN", spec: t.spec, script, attempts: 0, lastRun: run };
    };

    const results = await mapLanes(current, Math.max(1, deps.workers), (_t, i) => lanes[i], async (t, i) => {
        // No abort check here: a run that already happened must be recorded truthfully (a test that
        // passed stays VALIDATED even if the job is being cancelled). Cancellation only stops repairs.
        let script = scripts[i]!;
        let run = firstRuns[i]!;
        let attempt = 1;
        let repairs = 0;
        // A scheduled run's retries above already ran the test again; a run of approved tests re-runs only as its schedule says.
        let apiRerun = Boolean(deps.retryFailures || deps.repairsAreDrafts);
        // Cancelled before this test finished: nothing is recorded for it and nothing about it changes.
        if (run.notRun) return await notRun(t, script, run);
        await hooks.onAttempt(t, attempt, script, run);
        logRun(ctx, t.spec, run, attempt);

        let outcome: FinishedOutcome | undefined;
        if (isMissingBaseline(run)) {
            // First visual run: Playwright just wrote the baselines. Re-run once against them, and store them only when that passes:
            // a page that differs between two consecutive loads cannot be baselined, and a stored unstable picture would make the
            // next run report a visual change nobody approved.
            const fresh = run.newBaselines!;
            t.baselines = [...(t.baselines ?? []), ...fresh];
            ctx.emit({ stage: "validation", kind: "baseline_captured", message: `${t.spec.testId}: captured ${fresh.length} baseline screenshot(s); checking stability` });
            attempt++;
            const again = await runAgain(t, script);
            if (again) {
                run = again;
                await hooks.onAttempt(t, attempt, script, run);
                logRun(ctx, t.spec, run, attempt);
            } else outcome = cancelledOutcome(t, script, run, attempt);
            if (!outcome && run.status === "passed") await hooks.onNewBaselines?.(t, fresh);
            if (!outcome && run.status !== "passed") {
                const unstable = visualFinding(t.spec, run);
                outcome = {
                    status: "FAILED_VALIDATION",
                    reason: unstable
                        ? `Page is not visually stable between two consecutive loads (dynamic content?), so it cannot be baselined. ${unstable.replace(/^Visual change: /, "")}`
                        : summarise(run),
                    spec: t.spec,
                    script,
                    attempts: attempt,
                    lastRun: run,
                };
            }
        }
        // Scheduled re-runs: a failure gets another go straight away with the very same script. A pass after
        // a fail is a flaky pass (both results are recorded as executions), not a regression.
        // A load check is never run again straight away: a second round of up to 300 requests is exactly what it must not send (it confirms itself).
        // A risky check the run was not given the gate for skipped itself: no result, nothing changes, and one sentence says why.
        // A test that would end the shared session skipped itself (risky.ts sessionEndLine): never repaired, the reason says why.
        if (!outcome && run.status === "skipped" && endsSharedSession(t.spec)) outcome = { status: "FAILED_VALIDATION", reason: SESSION_END_SKIPPED, spec: t.spec, script, attempts: attempt, lastRun: run };
        if (!outcome && tokenStopped && tokenRefused(t, run)) outcome = { status: "FAILED_VALIDATION", reason: tokenStopped, spec: t.spec, script, attempts: attempt, lastRun: run };
        if (!outcome && run.status === "skipped" && riskyKindOf(t.spec)) {
            ctx.emit({ stage: "validation", kind: "risky_check_skipped", level: "warn", message: `${t.spec.testId}: ${RISKY_SKIPPED}` });
            return await notRun(t, script, run);
        }
        for (let retries = isLoadSpec(t.spec) || riskyKindOf(t.spec) ? 0 : (deps.retryFailures ?? 0); run.status !== "passed" && !outcome && retries > 0 && !ctx.signal?.aborted && !isVisionFailure(run); retries--) {
            ctx.emit({ stage: "validation", kind: "validation_retry", level: "warn", message: `${t.spec.testId} failed; running it again to tell a flaky test from a real failure` });
            attempt++;
            const again = await runAgain(t, script);
            if (!again) {
                outcome = cancelledOutcome(t, script, run, attempt);
                break;
            }
            run = again;
            await hooks.onAttempt(t, attempt, script, run);
            logRun(ctx, t.spec, run, attempt);
            if (run.status === "passed") ctx.emit({ stage: "validation", kind: "flaky_pass", level: "warn", message: `${t.spec.testId} passed on the re-run after failing: flagged as flaky` });
        }
        while (run.status !== "passed" && !outcome) {
            // A hand-written test is never repaired: nothing here may rewrite the person's code. It fails as it is, with the real reason.
            if (t.custom) {
                outcome = { status: "FAILED_VALIDATION", reason: testStepFault(run) ?? summarise(run), spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            // What the run proves comes first, whatever is left of the repair budget or whether a cancel has arrived: facts beat models,
            // and the class of a result (finding or failure) never depends on how many times the test was run on the way here.
            const known = classifyFailedRun(t.spec, run);
            if (known) {
                outcome = { ...known, spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            // The application refused the request because no API token is saved for the project: name that, instead of a mismatch no repair could fix.
            // With no token the script signs in for itself (C1) as the named account, or as the project's own when one is saved.
            const signInAs = t.spec.testData.signInAs;
            const signedIn = signInAs ? Boolean(deps.env.roles?.some((r) => r.name === signInAs)) : Boolean(deps.env.credentials);
            const noToken = missingApiTokenReason(t.spec, run, { apiToken: deps.env.apiToken, apiAuthHeader: deps.env.apiAuthHeader, signedIn });
            if (noToken) {
                outcome = { status: "FAILED_VALIDATION", reason: noToken, spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            // Health / security checks are deterministic: a model cannot "repair" a page that did not load or a
            // request that could not be made, so such a run is reported as it is. A C8 concurrency check is not run again either: its
            // parallel writes count against the run's caps once.
            if (isLoadSpec(t.spec) || t.spec.tags.includes("concurrency") || t.spec.source.origin === "health-check" || t.spec.source.origin === "security-check" || t.spec.source.origin === "performance-check" || t.spec.source.origin === "input-check" || t.spec.source.origin === "access-check" || t.spec.source.origin === "vision-check") {
                outcome = { status: "FAILED_VALIDATION", reason: summarise(run), spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            // Repairs are counted on their own: an immediate re-run of a failing script (scheduled runs) is not a repair attempt.
            if (repairs >= deps.maxRepairAttempts) {
                outcome = { status: "FAILED_VALIDATION", reason: summarise(run), spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            if (ctx.signal?.aborted) {
                outcome = cancelledOutcome(t, script, run, attempt);
                break;
            }
            // Repair without AI first (det-repair.ts): plain-rule fixes for a missing element, each tried with a real run; the model is asked only when none passes.
            if (!deps.repairsAreDrafts && t.spec.kind === "web" && t.scenario && deps.browser && deterministicRepairOn(ctx.config)) {
                const det = await repairWithoutAi({ ctx, browser: deps.browser, baseUrl: deps.render.baseUrl, spec: t.spec, run, credentials: deps.env.credentials, rerun: (spec) => runAgain(t, render(spec, t.framework), spec) });
                if (det.status === "stopped") {
                    outcome = cancelledOutcome(t, script, run, attempt);
                    break;
                }
                if (det.status === "fixed") {
                    t.spec = det.spec;
                    await hooks.onRepaired?.(t, det.spec, det.reason);
                    attempt++;
                    repairs++;
                    script = render(t.spec, t.framework);
                    run = det.run;
                    await hooks.onAttempt(t, attempt, script, run);
                    logRun(ctx, t.spec, run, attempt);
                    continue;
                }
            }
            // A happy path answered a 403 its document lists: kept as a finding to review, never repaired to expect 403 (owner 2026-12-18).
            const refused = documentedRefusal(t.spec, run, t.endpointDoc);
            if (refused) {
                outcome = { status: "NEEDS_REVIEW", reason: refused, spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            // A valid API call answered with a fixed address's documented 404 (the account has none yet): tested for that status, without
            // AI (api/documented-status.ts).
            const documented = !deps.repairsAreDrafts ? documentedCallerStatus(t.spec, run, t.endpointDoc) : undefined;
            if (documented) {
                t.spec = documented.spec;
                await hooks.onRepaired?.(t, documented.spec, documented.reason);
                ctx.emit({ stage: "validation", kind: "script_regenerated", message: `${t.spec.testId} regenerated (attempt ${attempt + 1}): ${documented.reason}` });
                attempt++;
                repairs++;
                script = render(t.spec, t.framework);
                const again = await runAgain(t, script);
                if (!again) {
                    outcome = cancelledOutcome(t, script, run, attempt);
                    break;
                }
                run = again;
                await hooks.onAttempt(t, attempt, script, run);
                logRun(ctx, t.spec, run, attempt);
                continue;
            }
            // One plain re-run before an API failure goes to the AI: a flaky answer then passes (flagged) instead of being repaired into the test.
            if (t.spec.kind === "api" && !apiRerun && !riskyKindOf(t.spec)) {
                apiRerun = true;
                ctx.emit({ stage: "validation", kind: "validation_retry", level: "warn", message: `${t.spec.testId} failed; running it again to tell a flaky test from a real failure` });
                attempt++;
                const again = await runAgain(t, script);
                if (!again) {
                    outcome = cancelledOutcome(t, script, run, attempt);
                    break;
                }
                run = again;
                await hooks.onAttempt(t, attempt, script, run);
                logRun(ctx, t.spec, run, attempt);
                if (run.status === "passed") ctx.emit({ stage: "validation", kind: "flaky_pass", level: "warn", message: `${t.spec.testId} passed on the re-run after failing: flagged as flaky` });
                continue;
            }
            let repair;
            try {
                if (t.spec.kind === "web" && t.scenario && deps.browser) {
                    repair = await repairWeb({
                        ctx,
                        browser: deps.browser,
                        baseUrl: deps.render.baseUrl,
                        model: deps.model,
                        scenario: t.scenario,
                        spec: t.spec,
                        run,
                        credentials: deps.env.credentials,
                        ...(t.spec.steps.some((s) => s.action === "continueAs") ? { accounts: switchableAccounts(deps.env.roles, deps.env.credentials) } : {}),
                        attempt,
                        secrets: secretsOfRun(deps.env),
                        ...(t.rules?.length ? { rules: t.rules } : {}),
                        ...(t.requirementIds?.length ? { requirementIds: t.requirementIds } : {}),
                        ...(deps.allowPurchases ? { allowPurchases: true } : {}),
                    });
                } else if (t.spec.kind === "api") {
                    repair = await repairApi(ctx, t.spec, run, t.endpointDoc);
                } else {
                    repair = { verdict: "unfixable" as const, reason: summarise(run) };
                }
            } catch (err) {
                // A reached AI limit degrades like a missing model: the failure stays as it is and is not repaired.
                const capped = isBudgetExceeded(err);
                const unavailable = capped || err instanceof LlmNotConfiguredError;
                repair = {
                    verdict: "unfixable" as const,
                    // Keep the real failure primary; the repair problem is secondary context.
                    reason: unavailable
                        ? `${summarise(run)} (automatic repair skipped: ${capped ? (err as Error).message : "no LLM configured"})`
                        : `${summarise(run)} (automatic repair failed: ${err instanceof Error ? err.message : String(err)})`,
                };
            }

            if (repair.verdict === "app_defect") {
                // A step that could not find or pick its element is the test's to fix, whatever the analysis says (test-fault.ts).
                const fault = testStepFault(run, run.failedStepIndex >= 0 ? t.spec.steps[run.failedStepIndex] : undefined, runStepRequests(run, hostOf(deps.env.apiBaseUrl ?? deps.env.baseUrl)));
                outcome = fault
                    ? { status: "FAILED_VALIDATION", reason: fault, spec: t.spec, script, attempts: attempt, lastRun: run }
                    : { status: "NEEDS_REVIEW", reason: repair.reason, spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            if (repair.verdict !== "fixed" || !repair.spec) {
                outcome = { status: "FAILED_VALIDATION", reason: repair.reason || summarise(run), spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }

            t.spec = repair.spec;
            await hooks.onRepaired?.(t, repair.spec, repair.reason);
            if (deps.repairsAreDrafts) {
                // Kept for a person to review; the approved version's failure is the result of this run.
                ctx.emit({ stage: "validation", kind: "repair_saved_for_review", level: "warn", message: `${t.spec.testId}: a repair was saved as a new version for review. It was not run.` });
                outcome = { status: "FAILED_VALIDATION", reason: `${summarise(run)} ${REPAIR_WAITS_FOR_REVIEW}`, spec: t.spec, script, attempts: attempt, lastRun: run };
                break;
            }
            ctx.emit({ stage: "validation", kind: "script_regenerated", message: `${t.spec.testId} regenerated (attempt ${attempt + 1}): ${repair.reason}` });
            attempt++;
            repairs++;
            script = render(t.spec, t.framework);
            const repaired = await runAgain(t, script);
            if (!repaired) {
                outcome = cancelledOutcome(t, script, run, attempt);
                break;
            }
            run = repaired;
            await hooks.onAttempt(t, attempt, script, run);
            logRun(ctx, t.spec, run, attempt);
        }

        // Flaky or broken: one more run of the final script before a new test is called unreliable (test weakness, never a defect).
        let heal: HealResult | undefined;
        if (outcome?.status === "FAILED_VALIDATION" && deps.confirmFailures && t.scenario && !t.custom && t.spec.kind === "web" && run.status !== "passed" && !ctx.signal?.aborted) {
            const again = await runAgain(t, script);
            if (again) {
                attempt++;
                await hooks.onAttempt(t, attempt, script, again);
                logRun(ctx, t.spec, again, attempt);
                if (again.status !== "passed" && deps.browser) {
                    heal = await proposeHeal({ browser: deps.browser, baseUrl: deps.render.baseUrl, spec: t.spec, run: again, credentials: deps.env.credentials }).catch(() => undefined);
                }
                outcome = { ...outcome, reason: reliabilityReason(run, again, outcome.reason, heal), attempts: attempt, lastRun: again.status === "passed" ? run : again };
            }
        }
        // A new test that passed must keep passing: it runs again (one runner process, one run after the other); any failure makes it flaky.
        const repeats = deps.repeatPasses ?? 0;
        if (!outcome && run.status === "passed" && repeats > 0 && t.scenario && !t.custom && t.spec.kind === "web" && !ctx.signal?.aborted) {
            // Each repeat types its own run tag: a sign-up made by the run before would otherwise say "already exists" (bench-seeded-9).
            const copies = Array.from({ length: repeats }, (_, k) => ({ ...input(t, runTagOf(t.spec) ? render(t.spec, t.framework, makeRunTag()) : script), filename: script.filename.replace(/(\.spec\.ts)?$/, (ext) => `.repeat${k + 1}${ext}`) }));
            const again = (await execute(ctx, deps, copies, 1, fresh)).filter((r) => !r.notRun);
            const failing = again.find((r) => r.status !== "passed");
            if (failing) {
                attempt++;
                await hooks.onAttempt(t, attempt, script, failing);
                logRun(ctx, t.spec, failing, attempt);
                const passed = 1 + again.filter((r) => r.status === "passed").length;
                outcome = { status: "FAILED_VALIDATION", reason: `Flaky: passed ${passed} of ${again.length + 1} runs. The failing run stopped at ${summarise(failing)}`.slice(0, 600), spec: t.spec, script, attempts: attempt, lastRun: failing };
                ctx.emit({ stage: "validation", kind: "flaky_pass", level: "warn", message: `${t.spec.testId} passed ${passed} of ${again.length + 1} runs: flagged as flaky` });
            }
        }
        // A passing run may carry plain notes (a low-confidence AI judgement): kept as the reason so a reviewer can see them.
        outcome ??= { status: "VALIDATED", ...(run.notes?.length ? { reason: run.notes.join("\n") } : {}), spec: t.spec, script, attempts: attempt, lastRun: run };
        await hooks.onFinal(t, outcome);
        // A test that could not find its element may get a repair SUGGESTION (never applied here). Deterministic, no model.
        if (outcome.status !== "VALIDATED" && !t.custom && hooks.onHealing && deps.browser && outcome.spec.kind === "web" && !ctx.signal?.aborted) {
            try {
                heal ??= await proposeHeal({ browser: deps.browser, baseUrl: deps.render.baseUrl, spec: outcome.spec, run: outcome.lastRun, credentials: deps.env.credentials });
                await hooks.onHealing(t, heal);
                if (heal.status === "proposed") ctx.emit({ stage: "validation", kind: "healing_proposed", message: `${t.spec.testId}: a likely replacement for a missing element was found (${heal.proposal.confidenceLabel} confidence); it waits for approval` });
            } catch (err) {
                ctx.emit({ stage: "validation", kind: "healing_failed", level: "warn", message: `${t.spec.testId}: could not look for a replacement element: ${err instanceof Error ? err.message : String(err)}` });
            }
        }
        // A phone test that could not find its element: the AI looks at the phone at that step and the test is tried once with its choice; a SUGGESTION
        // only, stored like a web one (mobile/repair/phone-repair.ts). Needs the phone (ctx.openDevice) and the project's Android app.
        if (outcome.status !== "VALIDATED" && !t.custom && hooks.onHealing && outcome.spec.kind === "mobile" && ctx.openDevice && deps.mobile?.target.appPackage && !ctx.signal?.aborted && phoneRepairTarget(outcome.spec, outcome.lastRun).ok) {
            ctx.emit({ stage: "validation", kind: "phone_repair_started", message: `${t.spec.testId}: an element was not found; the AI is looking at the phone to suggest a repair` });
            const heal = await proposePhoneRepair({
                ctx,
                spec: outcome.spec,
                run: outcome.lastRun,
                target: deps.mobile.target,
                credentials: deps.mobile.credentials ?? deps.env.credentials,
                // The test was written where the project allows changing data ("Save", "Submit"): its steps are repeated the same way.
                allowDataChanges: deps.allowPurchases === true,
                rerun: (spec) => runAgain(t, render(spec, t.framework), spec),
            });
            await hooks.onHealing(t, heal);
            ctx.emit(
                heal.status === "proposed"
                    ? { stage: "validation", kind: "healing_proposed", message: `${t.spec.testId}: the AI suggests a repair (${heal.proposal.confidenceLabel} confidence); it waits for approval` }
                    : { stage: "validation", kind: "phone_repair_none", message: `${t.spec.testId}: no repair suggested: ${heal.reason}` },
            );
        }
        return outcome;
    });

    const crashed: Array<Promise<void>> = [];
    const outcomes = results.map((r, i) => {
        if (r.ok) return r.value;
        // An unexpected exception must never turn into a silent pass.
        const t = current[i]!;
        const script = scripts[i]!;
        const reason = r.error instanceof Error ? r.error.message : String(r.error);
        const outcome: FinishedOutcome = {
            status: "FAILED_VALIDATION",
            reason: `Validation crashed: ${reason}`,
            spec: t.spec,
            script,
            attempts: 1,
            lastRun: firstRuns[i]!,
        };
        crashed.push(
            hooks.onFinal(t, outcome).catch((e) =>
                ctx.emit({ stage: "validation", kind: "persist_failed", level: "error", message: `${t.spec.testId}: ${e instanceof Error ? e.message : String(e)}` }),
            ),
        );
        return outcome;
    });
    await Promise.all(crashed);
    const refused = outcomes.filter((o) => o.reason === MISSING_API_TOKEN_REASON || o.reason === SESSION_REFUSED_REASON || (o.status === "FAILED_VALIDATION" && o.reason?.startsWith(API_NOT_SIGNED_IN))).map((o) => o.spec.testId);
    if (refused.length) ctx.emit({ stage: "validation", kind: "api_token_needed", level: "warn", message: apiTokenNeeded(refused) });
    // Cleanup never changes a test's result and never fails the job: it is reported in the ledger and as a plain job event.
    if (collector && deps.cleanup) {
        try {
            const finished = await finishCleanup(ctx, collector, { enabled: deps.cleanup.enabled, apiBaseUrl: deps.env.apiBaseUrl ?? deps.env.baseUrl, credentials: { apiToken: deps.env.apiToken, apiAuthHeader: deps.env.apiAuthHeader }, guard: deps.cleanup.guard, fetch: deps.cleanup.fetch });
            if (finished.length) await hooks.onCleanup?.(finished);
        } catch (err) {
            ctx.emit({ stage: "validation", kind: "cleanup_failed", level: "warn", message: `Records the tests created could not be removed: ${err instanceof Error ? err.message : String(err)}` });
        }
    }
    return outcomes;
}

/**
 * What a failed run proves by itself, without a model: a signed-in check whose sign-in did not work, an AI judgement that could not
 * run (both plain failures, nothing a repair could change) or an application finding. Undefined = the run needs the repair step
 * (or is a plain failure). The ONE place that decides this: the validation loop (first analysis, re-runs, schedules, triggers,
 * runbooks) and runs against a named environment all call it, so a finding is a finding wherever the test runs.
 */
export function classifyFailedRun(spec: TestSpec, run: ScriptRun): { status: "NEEDS_REVIEW" | "FAILED_VALIDATION"; reason: string } | undefined {
    // A test that tracks a known bug passed: the bug seems fixed. Said as it is, never repaired (a repair would only make it fail again).
    if (run.error?.startsWith(KNOWN_BUG_FIXED)) return { status: "FAILED_VALIDATION", reason: run.error };
    // The phone could not run the test (its test helper crashed twice, it went offline, pre-flight stopped the run): the reason as it is, no repair.
    if (spec.kind === "mobile" && run.status === "error" && isPhoneInfrastructure(run)) return { status: "FAILED_VALIDATION", reason: run.error! };
    // A signed-in check whose sign-in did not work never reached the page under test: a plain failure, not a finding and not repairable.
    const noSignIn = signInFailure(spec, run);
    if (noSignIn) return { status: "FAILED_VALIDATION", reason: noSignIn };
    // A visitor's check of a page behind a sign-in landed elsewhere: "not checked, needs a sign-in", never a finding, never repaired.
    const notReached = notReachedReason(spec, run);
    if (notReached) return { status: "FAILED_VALIDATION", reason: notReached };
    // An AI judgement that could not run (no model, no image support, unusable answer) says nothing about the page:
    // a plain failure with its plain reason, not a finding and not something a repair could change.
    const noVision = visionUnavailable(spec, run);
    if (noVision) return { status: "FAILED_VALIDATION", reason: noVision };
    // A page that loaded a captcha stopped the test: said plainly, never sent to repair (hard sign-ins, ../auth/captcha-run.ts). An
    // accessibility or health check that finished on the application's own page was not stopped: what it found is kept (below).
    const captcha = captchaFinding(spec, run);
    if (captcha && !((a11yFinding(spec, run) ?? healthFinding(spec, run)) && captchaOnOwnPage(spec, run))) return { status: "NEEDS_REVIEW", reason: captcha };
    // A test that started from the saved sign-in and ended on the sign-in page: the sign-in ran out during the run, not the application's fault.
    const ranOut = savedSignInRanOutIn(spec, run);
    if (ranOut) return { status: "FAILED_VALIDATION", reason: ranOut };
    // A wrong-type value the API accepted, where nothing states it is refused, is the test's expectation, not a finding (api/test-specs.ts).
    const unstatedType = unstatedTypeAccepted(spec, run);
    if (unstatedType) return { status: "FAILED_VALIDATION", reason: unstatedType };
    const emptyList = emptyPagingList(spec, run);
    if (emptyList) return { status: "FAILED_VALIDATION", reason: emptyList };
    // Facts beat models: some API failures are unambiguous application findings.
    const finding = deterministicFinding(spec, run);
    if (finding) return { status: "NEEDS_REVIEW", reason: finding };
    return undefined;
}

/** A paging check (api/test-specs.ts) whose first page answered 2xx with no record: nothing to page, so no finding and nothing to repair. */
function emptyPagingList(spec: TestSpec, run: ScriptRun): string | undefined {
    const failed = run.steps.find((s) => s.status === "failed");
    const first = run.responses[0];
    if (!spec.tags.includes("paging") || !first || first.status < 200 || first.status > 299 || !failed?.error?.includes('Could not capture "pagingFirst"')) return undefined;
    return `The list was empty: nothing to page. ${first.method} ${first.path} answered HTTP ${first.status} with no records; the paging check runs again once there are some.`;
}

/**
 * The finding (an application problem, not a test problem) a failed run proves by itself, if any. Shared by the validation loop and
 * by runs against a named environment, which classify results the same way but never repair.
 */
export function deterministicFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    return spec.kind === "api"
        ? (securityFinding(spec, run) ?? accessFinding(spec, run) ?? contractFinding(spec, run) ?? latencyFinding(spec, run) ?? loadFinding(spec, run) ?? apiFinding(spec, run))
        : (phoneQualityFinding(spec, run) ?? a11yFinding(spec, run) ?? healthFinding(spec, run) ?? performanceFinding(spec, run) ?? inputFinding(spec, run) ?? accessFinding(spec, run) ?? visionFinding(spec, run) ?? visualFinding(spec, run) ?? webSecurityCheckFinding(spec, run));
}

/**
 * A C11 page check the engine made itself (security/functional.ts, stored markup injection): every step up to its stated check passed
 * and the stated check failed. That is a fact about the page, like the API branch's security-check case in apiFinding.
 */
export function webSecurityCheckFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    if (spec.source.origin !== "security-check" || run.status !== "failed") return undefined;
    const failed = run.steps.find((s) => s.status === "failed");
    const step = failed ? spec.steps[failed.index] : undefined;
    if (!failed || step?.action !== "assert" || !step.source) return undefined;
    if (run.steps.some((s) => s.index < failed.index && s.status !== "passed")) return undefined;
    const detail = (failed.error ?? "").split("\n").filter((l, i) => i === 0 || /^(Expected|Received):/.test(l.trim())).map((l) => l.trim()).join(" ").slice(0, 300);
    return `The page breaks a stated rule (${step.source.slice(0, 200)}): the check "${failed.title}" failed: ${detail}`;
}

/** How many responses a run records up to and including step `index`: a request sent several times at once (C8 `parallel`) records each copy's answer. */
const responsesThrough = (spec: TestSpec, index: number): number => spec.steps.slice(0, index + 1).reduce((n, s) => n + (s.action === "request" ? (s.parallel ?? 1) : 0), 0);

/**
 * Deterministic classification of API failures that are application findings, not test bugs:
 *  - any 5xx response (a server error is never the correct answer);
 *  - a "no credentials" test of an OpenAPI operation that answered 2xx (documented auth not enforced); of an observed call, a low "check this";
 *  - a documented case (C2, tag "documented") whose documented refusal status was answered with a success: the request breaks a rule the
 *    API document states and the API accepted it;
 *  - a check of a documented refusal answered with another refusal (a low finding: the document and the application disagree).
 */
export function apiFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    const failed = run.steps.find((s) => s.status === "failed");
    if (!failed) return undefined;
    const upTo = responsesThrough(spec, failed.index);
    const last = run.responses.slice(0, upTo).at(-1);
    if (!last) return undefined;
    if (last.status >= 500) {
        return `Server error: ${last.method} ${last.path} returned ${last.status} (step "${failed.title}").`;
    }
    const noAuth = spec.steps.slice(0, failed.index + 1).some((s) => s.action === "request" && s.auth === "none");
    // Only the API document or a person's own test states a sign-in rule: an observed call carried a token because the app sends it
    // everywhere, public calls too (api-1).
    if (spec.tags.includes("auth") && ["openapi", "manual", "imported"].includes(spec.source.origin) && noAuth && last.status >= 200 && last.status < 300) {
        return `Possible security issue: ${last.method} ${last.path} is documented as requiring authentication but returned ${last.status} without credentials.`;
    }
    // An undocumented call the browser sent signed in may still be public: worth a look, not a security fact (owner 2026-12-18, low).
    if (spec.tags.includes("auth") && spec.source.origin === "network" && noAuth && last.status >= 200 && last.status < 300) {
        return `${OPEN_WITHOUT_CREDENTIALS} ${last.method} ${last.path} returned ${last.status} without a token or cookie. The browser sent it signed in and no API document says whether it is public: check that anyone may read this.`;
    }
    const step = spec.steps[failed.index];
    if (spec.tags.includes("documented") && step?.action === "assertResponse" && step.check === "status" && last.status >= 200 && last.status < 300) {
        return `The API does not keep a rule its document states: its document says HTTP ${String(step.expected)} for this request, and ${last.method} ${last.path} accepted it with HTTP ${last.status} (step "${failed.title}").`;
    }
    // A documented refusal answered with another one (422 for the documented 400): a low finding, never a quiet test fix (owner
    // 2026-12-18). 401, 403 and 429 are about the caller or the rate, not this request, so they stay failures.
    if (step?.action === "assertResponse" && step.check === "status" && step.source?.startsWith("API document:")) {
        const want = Number(step.expected);
        if (want >= 400 && want < 500 && last.status >= 400 && last.status < 500 && last.status !== want && ![401, 403, 429].includes(last.status)) {
            return `${DOCUMENT_DISAGREES}: the document says HTTP ${want} for this request, and ${last.method} ${last.path} answered HTTP ${last.status} (step "${failed.title}").`;
        }
    }
    // A C11 check the engine made itself (security/functional.ts): a stated check that failed on an answer the API accepted is a fact.
    if (spec.source.origin === "security-check" && step?.action === "assertResponse" && step.source && last.status >= 200 && last.status < 300) {
        return `The API breaks a stated rule (${step.source.slice(0, 200)}): ${last.method} ${last.path} answered HTTP ${last.status}, and the check "${failed.title}" failed: ${(failed.error ?? "").split("\n")[0]!.slice(0, 300)}`;
    }
    // Checks judged by code on answers the API accepted are facts, not tests to repair: a database check (C10), and in a C5 probe case
    // (tag "invariant"), a C9 read-back, a C6 backend operation or a C8 concurrency check, its relation or its documented refusal.
    const accepted = last.status >= 200 && last.status < 300;
    // A database check is judged on the stored rows, not on an answer: the one before it may be a documented refusal (a deleted record).
    if (step?.action === "assertResponse" && step.check === "dbCheck" && failed.error?.includes(DB_FAILURE_PREFIX)) {
        return `The stored data does not match what the API accepted: ${failed.error.slice(failed.error.indexOf(DB_FAILURE_PREFIX)).split("\n")[0]!.slice(0, 400)}`;
    }
    const codeJudged = ["invariant", "readback", "backend", "concurrency", "paging"].some((t) => spec.tags.includes(t));
    if (codeJudged && accepted && step?.action === "assertResponse" && step.check === "status" && Number(step.expected) >= 400 && Number(step.expected) < 500) {
        return `The API does not keep a rule its document states: it says HTTP ${String(step.expected)} here, and ${last.method} ${last.path} accepted it with HTTP ${last.status} (step "${failed.title}").`;
    }
    // A read-back (C9) that returns something else than an accepted write sent: the stated value cannot be "repaired" to the app's answer.
    if (spec.tags.includes("readback") && accepted && step?.action === "assertResponse" && step.check === "jsonPath" && step.source === `standard rule: ${STANDARD_RULES.readBack}`) {
        const writes = spec.steps.slice(0, failed.index).flatMap((s, i) => (s.action === "request" && s.method !== "GET" ? [i] : []));
        const at = writes.length ? responsesThrough(spec, writes.at(-1)!) : 0;
        const write = at ? run.responses[at - 1] : undefined;
        const pair = (failed.error ?? "").split("\n").map((l) => l.trim()).filter((l) => /^(Expected|Received):/.test(l));
        const valueOf = (label: string) => {
            const raw = pair.find((l) => l.startsWith(label))?.slice(label.length).trim();
            if (raw === undefined) return undefined;
            try {
                return JSON.parse(raw) as unknown;
            } catch {
                return raw;
            }
        };
        if (write && write.status >= 200 && write.status < 300 && !sameValueAs(valueOf("Expected:"), valueOf("Received:"))) {
            const detail = pair.join(" ").slice(0, 300);
            return `The API does not keep what was written: ${write.method} ${write.path} was accepted with HTTP ${write.status}, and ${last.method} ${last.path} returns another ${step.path ?? "value"} (step "${failed.title}")${detail ? `: ${detail}` : ""}.`;
        }
    }
    if (codeJudged && step?.action === "assertResponse" && step.check === "relation" && accepted && failed.error?.includes(RELATION_FAILURE_PREFIX)) {
        const relation = failed.error.slice(failed.error.indexOf(RELATION_FAILURE_PREFIX)).split("\n")[0]!.slice(0, 400);
        // The paging check reads its rule from a parameter's name, not from anything stated.
        if (spec.tags.includes("paging")) return `The list does not page as asked (${step.description || failed.title}): ${relation}`;
        return `The API breaks a stated rule${step.source ? ` (requirement ${step.source})` : ""}: ${relation}`;
    }
    return undefined;
}

/**
 * Why a new test could not be made reliable, from its last failing run and one more run of the same script: flaky (passed once) or
 * broken (failed both times, at the same step or not), with the healing candidate when an equivalent element exists. Any analysis
 * that differs from the plain failure is kept after it.
 */
export function reliabilityReason(failed: ScriptRun, again: ScriptRun, analysis: string | undefined, heal?: HealResult): string {
    const extra = analysis && analysis !== summarise(failed) ? ` Analysis: ${analysis}` : "";
    if (again.status === "passed") return `Flaky: passed 1 of 2 runs. The failing run stopped at ${summarise(failed)}${extra}`.slice(0, 600);
    const step = (r: ScriptRun) => r.steps.find((s) => s.status === "failed")?.title;
    const where = step(failed) === step(again) ? `Fails every time at ${summarise(again)}` : `Failed on both runs, at different steps: ${summarise(failed)}; then ${summarise(again)}`;
    const replacement = heal?.status === "proposed" ? ` ${heal.proposal.oldDescription} is gone; a likely replacement is ${heal.proposal.newDescription} (it waits for approval).` : "";
    return `${where.replace(/\.$/, "")}.${replacement}${extra}`.slice(0, 800);
}

export function summarise(run: ScriptRun): string {
    const failed = run.steps.find((s) => s.status === "failed");
    return `${failed ? failed.title + " — " : ""}${(failed?.error ?? run.error ?? run.status).split("\n")[0]}`.slice(0, 400);
}

function logRun(ctx: EngineContext, spec: TestSpec, run: ScriptRun, attempt: number) {
    ctx.emit({
        stage: "validation",
        kind: run.status === "passed" ? "validation_passed" : "validation_failed",
        level: run.status === "passed" ? "info" : "warn",
        message: `${spec.testId} ${run.status === "passed" ? "passed" : "failed"} (attempt ${attempt}, ${run.durationMs}ms)${run.status === "passed" ? "" : ": " + summarise(run)}`,
        data: { testId: spec.testId, attempt, status: run.status },
    });
}
