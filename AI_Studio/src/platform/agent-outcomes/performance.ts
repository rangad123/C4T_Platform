/**
 * The Performance Testing Agent's outcome (SPEC §3): each page's timings, slowest first, the timings of the safe API calls it made
 * (lead, 2026-11-24: they explain what it did), and the load result of the runs that allowed a load check. Computed on read from what its runs saved: the page speed and load checks the engine made (orchestrator.ts persistNew
 * meta.performance / meta.load), their results, and what they measured (perf-store.ts perf_metrics). A newer run's timing of a page or
 * call replaces an older one's; a stopped run's part counts. What it means (the problems, what was not timed and why) is added from the
 * rows by performance-problems.ts.
 */
import { notReachedReason } from "../../engine/a11y/specs.js";
import { signInFailure } from "../../engine/identity/signed-in.js";
import { LATENCY_FAILURE_PREFIX, LATENCY_NOT_MEASURED } from "../../engine/performance/latency.js";
import { LOAD_FAILURE_PREFIX, LOAD_NOT_MEASURED } from "../../engine/performance/load.js";
import { PERFORMANCE_FAILURE_PREFIX } from "../../engine/performance/checks.js";
import { DETAILS_EXPIRED } from "../../engine/retention/rules.js";
import type { ScriptRun } from "../../engine/validation/runner.js";
import { testHistory, type Sample } from "../quality/perf-store.js";
import { TERMINAL_STATES, type JobRow, type TestRow } from "../repo.js";
import { gapsOf, problemsOf, RUN_STOPPED, type SpeedGap, type SpeedProblem } from "./performance-problems.js";
import { counted, type AgentOutcomeCtx, type WorkspaceOutcomeModule } from "./types.js";

/** Within its budgets, over one (the check failed on a budget), or no measurement to judge (the check could not run). */
export type Verdict = "within" | "over" | "not-measured";

export interface PageTiming {
    testId: string;
    path: string;
    title: string;
    signedIn: boolean;
    /** The test account it was timed as; absent for a visitor and for the project's own sign-in. */
    account?: string;
    verdict: Verdict;
    /** What was over budget, or why nothing was measured, or a passing check's note. */
    note: string | null;
    metrics: Sample[];
    jobId: string;
}

/** A timed API call, or a load check of one. */
export interface EndpointResult {
    testId: string;
    endpoint: string;
    verdict: Verdict;
    note: string | null;
    metrics: Sample[];
    jobId: string;
}

export interface PerformanceOutcome {
    runs: number;
    /** Slowest first, by when the main content appears (else when the page finished loading); unmeasured pages last. */
    pages: PageTiming[];
    /** Safe API calls timed one at a time. */
    calls: EndpointResult[];
    load: EndpointResult[];
    /** One per kind of problem, worst first, and what was not timed by cause: in the route's answer (performance-problems.ts). */
    problems?: SpeedProblem[];
    notMeasured?: SpeedGap[];
}

const pageOf = (t: TestRow): string | undefined => t.spec.steps.filter((s) => s.action === "navigate").map((s) => (s as { url?: string }).url).at(-1);
/** The check's own sentence, without its prefix, its advice and its severity tags. */
const own = (reason: string, prefix: string) => reason.slice(reason.indexOf(prefix) + prefix.length).split(/^how to fix:/im)[0]!.replace(/\s*\[(?:high|medium|low)\]/g, "").trim();
const isWaiting = (t: TestRow) => t.validationStatus === "PENDING" || t.validationStatus === "VALIDATING";
/** A reason cut by retention: a web check's failed step still says whether it could not sign in or never reached its page. */
function reasonKept(ctx: AgentOutcomeCtx, t: TestRow): string | null {
    if (isWaiting(t)) return RUN_STOPPED;
    if (t.validationReason !== DETAILS_EXPIRED) return t.validationReason;
    // The only API checks that pass with no numbers are the refused and the rate-limited ones (latency.ts, load.ts).
    if (t.kind === "api") return t.validationStatus === "VALIDATED" ? "The application refused this call or limited how often it can be called. The details are no longer kept." : DETAILS_EXPIRED;
    const last = ctx.p.repo.listExecutions(t.id)[0] as ScriptRun | undefined;
    return (last && (signInFailure(t.spec, last) ?? notReachedReason(t.spec, last))) || DETAILS_EXPIRED;
}

/**
 * `skipped`: the notes a check that passed without measuring writes (a refusal, a rate limit). Such a pass is "not measured", never
 * "within", and a check that was not measured shows no numbers: they would be an earlier run's, or a few answers before a rate limit.
 */
const verdictOf = (ctx: AgentOutcomeCtx, t: TestRow, prefix: string, metrics: Sample[], skipped?: RegExp): { verdict: Verdict; note: string | null; metrics: Sample[] } => {
    const reason = t.validationReason ?? "";
    if (reason.includes(prefix)) return { verdict: "over", note: own(reason, prefix), metrics };
    const unmeasured = skipped && reason.split("\n").find((l) => skipped.test(l));
    if (t.validationStatus === "VALIDATED" && metrics.length && !unmeasured) return { verdict: "within", note: reason || null, metrics };
    return { verdict: "not-measured", note: unmeasured || reasonKept(ctx, t)?.split("\n")[0] || null, metrics: [] };
};
const latest = async (ctx: AgentOutcomeCtx, t: TestRow): Promise<Sample[]> => (await testHistory(ctx.p.sql, t.id, 1)).latest.map(({ at: _at, ...s }) => s);

async function build(ctx: AgentOutcomeCtx, runs: JobRow[]): Promise<PerformanceOutcome> {
    const pages = new Map<string, PageTiming>();
    const calls = new Map<string, EndpointResult>();
    const loads = new Map<string, EndpointResult>();
    // Which run an address's row is from ("page /cart"), and the newest run with checks of each sort ("page").
    const runOf = new Map<string, string>();
    const add = async (job: JobRow, t: TestRow) => {
        const meta = t.generationMeta ?? {};
        const endpoint = t.kind === "api" && typeof meta.endpoint === "string" ? meta.endpoint : undefined;
        const path = t.kind === "web" ? pageOf(t) : undefined;
        const address = endpoint ?? path;
        if (!address) return;
        const signedIn = Boolean(meta.signedIn);
        const account = signedIn ? / \(signed in as (.+)\)$/.exec(t.title)?.[1] : undefined;
        const [sort, into, prefix, skipped] = path
            ? (["page", pages, PERFORMANCE_FAILURE_PREFIX, undefined] as const)
            : meta.load
              ? (["load", loads, LOAD_FAILURE_PREFIX, LOAD_NOT_MEASURED] as const)
              : (["call", calls, LATENCY_FAILURE_PREFIX, LATENCY_NOT_MEASURED] as const);
        const key = `${signedIn ? `signed-in ${account ?? ""} ` : ""}${address}`;
        // A page a newer run checked is that run's, signed in or not: /account is not listed again as an older run saw it.
        if (into.has(key) || (runOf.get(`${sort} ${address}`) ?? job.id) !== job.id) return;
        const v = verdictOf(ctx, t, prefix, await latest(ctx, t), skipped);
        if (!runOf.has(sort)) runOf.set(sort, job.id);
        // No timing, from a run older than the newest one with such checks: nothing to say (a call no longer made would stay for ever).
        if (v.verdict === "not-measured" && runOf.get(sort) !== job.id) return;
        runOf.set(`${sort} ${address}`, job.id);
        if (path) pages.set(key, { testId: t.id, path, title: t.title, signedIn, ...(account && account !== "the default account" ? { account } : {}), ...v, jobId: job.id });
        else (meta.load ? loads : calls).set(key, { testId: t.id, endpoint: address, ...v, jobId: job.id });
    };
    // Newest run first. What a run ended without checking comes last: an older run's timing of it stands.
    const unchecked: Array<[JobRow, TestRow]> = [];
    for (const job of runs) {
        for (const t of ctx.p.repo.listTests(ctx.projectId, { jobId: job.id })) {
            if (!t.generationMeta?.performance) continue;
            if (!isWaiting(t)) await add(job, t);
            else if (TERMINAL_STATES.includes(job.status)) unchecked.push([job, t]);
        }
    }
    for (const [job, t] of unchecked) await add(job, t);
    const speed = (p: PageTiming) => (p.metrics.find((x) => x.metric === "lcp") ?? p.metrics.find((x) => x.metric === "load"))?.value ?? -1;
    const o: PerformanceOutcome = { runs: runs.length, pages: [...pages.values()].sort((a, b) => speed(b) - speed(a) || a.path.localeCompare(b.path)), calls: [...calls.values()].sort((a, b) => a.endpoint.localeCompare(b.endpoint)), load: [...loads.values()] };
    return { ...o, problems: problemsOf(o), notMeasured: gapsOf(o) };
}

export const outcome: WorkspaceOutcomeModule<PerformanceOutcome> = {
    outcome: (ctx) => build(ctx, ctx.runs),
    runOutcome: async (ctx, jobId) => {
        const run = ctx.runs.find((j) => j.id === jobId);
        return run && build(ctx, [run]);
    },
    headline: (o) => {
        if (!o.runs) return null;
        const problems = problemsOf(o).length;
        // A page that could not be measured was not timed: counted apart, so "2 pages timed" never stands for pages with no timing.
        const unmeasured = o.pages.filter((p) => p.verdict === "not-measured").length;
        const calls = [...o.calls, ...o.load].filter((c) => c.verdict === "not-measured").length;
        return [counted(o.pages.length - unmeasured, "page") + " timed", problems ? `${counted(problems, "thing")} to fix` : null, unmeasured ? `${unmeasured} not measured` : null, calls ? `${counted(calls, "API check")} without a timing` : null].filter(Boolean).join(", ");
    },
    // A gap with no fix is the agent's own limit (only a few signed-in pages are timed): nothing for a person to do.
    unresolved: (o) => (problemsOf(o).length ? "problems" : gapsOf(o).some((g) => g.fix) || !(o.pages.length + o.calls.length + o.load.length) ? "unclear" : null),
};
