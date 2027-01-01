/**
 * The Performance Testing Agent's outcome (SPEC §3): each page's timings, slowest first, the timings of the safe API calls it made
 * (lead, 2026-11-24: they explain what it did), and the load result of the runs that allowed a load check. Computed on read from what its runs saved: the page speed and load checks the engine made (orchestrator.ts persistNew
 * meta.performance / meta.load), their results, and what they measured (perf-store.ts perf_metrics). A newer run's timing of a page or
 * call replaces an older one's; a stopped run's part counts.
 */
import { LATENCY_FAILURE_PREFIX, LATENCY_NOT_MEASURED } from "../../engine/performance/latency.js";
import { LOAD_FAILURE_PREFIX, LOAD_NOT_MEASURED } from "../../engine/performance/load.js";
import { PERFORMANCE_FAILURE_PREFIX } from "../../engine/performance/checks.js";
import { testHistory, type Sample } from "../quality/perf-store.js";
import type { JobRow, TestRow } from "../repo.js";
import { counted, type AgentOutcomeCtx, type AgentOutcomeModule } from "./types.js";

/** Within its budgets, over one (the check failed on a budget), or no measurement to judge (the check could not run). */
export type Verdict = "within" | "over" | "not-measured";

export interface PageTiming {
    testId: string;
    path: string;
    title: string;
    signedIn: boolean;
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
}

const pageOf = (t: TestRow): string | undefined => t.spec.steps.filter((s) => s.action === "navigate").map((s) => (s as { url?: string }).url).at(-1);
/** The check's own sentence, without its prefix, its advice and its severity tags. */
const own = (reason: string, prefix: string) => reason.slice(reason.indexOf(prefix) + prefix.length).split(/^how to fix:/im)[0]!.replace(/\s*\[(?:high|medium|low)\]/g, "").trim();
/**
 * `skipped`: the notes a check that passed without measuring writes (a refusal, a rate limit). Such a pass is "not measured", never
 * "within", and a check that was not measured shows no numbers: they would be an earlier run's, or a few answers before a rate limit.
 */
const verdictOf = (t: TestRow, prefix: string, metrics: Sample[], skipped?: RegExp): { verdict: Verdict; note: string | null; metrics: Sample[] } => {
    const reason = t.validationReason ?? "";
    if (reason.includes(prefix)) return { verdict: "over", note: own(reason, prefix), metrics };
    const unmeasured = skipped && reason.split("\n").find((l) => skipped.test(l));
    if (t.validationStatus === "VALIDATED" && metrics.length && !unmeasured) return { verdict: "within", note: reason || null, metrics };
    return { verdict: "not-measured", note: unmeasured || reason.split("\n")[0] || null, metrics: [] };
};
const latest = async (ctx: AgentOutcomeCtx, t: TestRow): Promise<Sample[]> => (await testHistory(ctx.p.sql, t.id, 1)).latest.map(({ at: _at, ...s }) => s);

async function build(ctx: AgentOutcomeCtx, runs: JobRow[]): Promise<PerformanceOutcome> {
    const pages = new Map<string, PageTiming>();
    const calls = new Map<string, EndpointResult>();
    const loads = new Map<string, EndpointResult>();
    // Newest run first: a page or endpoint it measured is its row.
    for (const job of runs) {
        for (const t of ctx.p.repo.listTests(ctx.projectId, { jobId: job.id })) {
            const meta = t.generationMeta ?? {};
            if (!meta.performance) continue;
            if (t.kind === "api" && typeof meta.endpoint === "string") {
                const [into, prefix, skipped] = meta.load ? [loads, LOAD_FAILURE_PREFIX, LOAD_NOT_MEASURED] : [calls, LATENCY_FAILURE_PREFIX, LATENCY_NOT_MEASURED];
                if (into.has(meta.endpoint)) continue;
                into.set(meta.endpoint, { testId: t.id, endpoint: meta.endpoint, ...verdictOf(t, prefix, await latest(ctx, t), skipped), jobId: job.id });
                continue;
            }
            const path = t.kind === "web" ? pageOf(t) : undefined;
            if (!path) continue;
            const signedIn = Boolean(meta.signedIn);
            const key = `${signedIn ? "signed-in " : ""}${path}`;
            if (pages.has(key)) continue;
            pages.set(key, { testId: t.id, path, title: t.title, signedIn, ...verdictOf(t, PERFORMANCE_FAILURE_PREFIX, await latest(ctx, t)), jobId: job.id });
        }
    }
    const speed = (p: PageTiming) => (p.metrics.find((x) => x.metric === "lcp") ?? p.metrics.find((x) => x.metric === "load"))?.value ?? -1;
    return { runs: runs.length, pages: [...pages.values()].sort((a, b) => speed(b) - speed(a) || a.path.localeCompare(b.path)), calls: [...calls.values()].sort((a, b) => a.endpoint.localeCompare(b.endpoint)), load: [...loads.values()] };
}

export const outcome: AgentOutcomeModule<PerformanceOutcome> = {
    outcome: (ctx) => build(ctx, ctx.runs),
    runOutcome: async (ctx, jobId) => {
        const run = ctx.runs.find((j) => j.id === jobId);
        return run && build(ctx, [run]);
    },
    headline: (o) => {
        if (!o.runs) return null;
        const over = o.pages.filter((p) => p.verdict === "over").length;
        // A page that could not be measured was not timed: counted apart, so "2 pages timed" never stands for pages with no timing.
        const unmeasured = o.pages.filter((p) => p.verdict === "not-measured").length;
        return [counted(o.pages.length - unmeasured, "page") + " timed", over ? `${over} over budget` : null, unmeasured ? `${unmeasured} not measured` : null].filter(Boolean).join(", ");
    },
};
