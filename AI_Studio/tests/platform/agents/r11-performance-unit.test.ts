/**
 * The Performance agent's outcome in plain words (agent-outcomes/performance.ts, performance-problems.ts): one problem per kind with the
 * places it is on; what was not timed by cause, with what to do, also once retention cut the reason; one row per page whichever run
 * checked it; the load check's places go to calls that can answer it.
 */
import { describe, expect, it, vi } from "vitest";
import { reasonSeverity } from "../../../src/engine/check-finding.js";
import { loadPerfRuntime, PERF_GOOD, PERFORMANCE_FAILURE_PREFIX } from "../../../src/engine/performance/checks.js";
import { LATENCY_FAILURE_PREFIX, latencyFinding, loadLatencyRuntime } from "../../../src/engine/performance/latency.js";
import { generateLoadSpecs, LOAD_HELPER_SOURCE, loadLoadRuntime } from "../../../src/engine/performance/load.js";
import { DETAILS_EXPIRED, expiredReason } from "../../../src/engine/retention/rules.js";
import type { ApiEndpointModel } from "../../../src/engine/understanding/app-model.js";
import { assessSeverity } from "../../../src/engine/validation/severity.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { categorize } from "../../../src/cli/model.js";
import { outcome, type PerformanceOutcome } from "../../../src/platform/agent-outcomes/performance.js";
import { problemsOf } from "../../../src/platform/agent-outcomes/performance-problems.js";
import type { AgentOutcomeCtx } from "../../../src/platform/agent-outcomes/types.js";

const PAGE_FAIL = "Page speed check failed: 1 measurement is over budget on this page (median of 3 fresh loads)\n- [low] ";
const SIGN_IN = [
    { action: "navigate", url: "/login", description: "Open the sign-in page (/login)" },
    { action: "assert", check: "hidden", description: "Signed in as the default account: no sign-in form is shown" },
];
type Metric = [metric: string, value: number, budget?: number, unit?: string];
interface Row { page?: string; as?: string; call?: string; load?: string; status?: string; reason?: string | null; metrics?: Metric[]; failedStep?: number }

/** Runs newest first, each with its checks as the worker leaves them. */
async function of(runs: Array<{ id: string; status?: string; rows: Row[] }>): Promise<PerformanceOutcome> {
    const metrics = new Map<string, unknown[]>();
    const executions = new Map<string, unknown[]>();
    const tests = new Map(runs.map((run) => [run.id, run.rows.map((r, i) => {
        const id = `${run.id}-${i}`;
        metrics.set(id, (r.metrics ?? []).map(([metric, value, budget, unit]) => ({ execution_id: "e", metric, value, unit: unit ?? "ms", budget: budget ?? null, at: "2026-12-30T10:00:00.000Z" })));
        if (r.failedStep !== undefined) executions.set(id, [{ status: "failed", error: null, steps: [{ index: r.failedStep, title: "step", status: "failed", error: null }] }]);
        const steps = r.page ? [...(r.as ? SIGN_IN : []), { action: "navigate", url: r.page }, { action: "assert", check: "pageSpeed" }] : [];
        return {
            id, kind: r.page ? "web" : "api", title: r.as ? `Page loads quickly (${r.page}) (signed in as ${r.as})` : "t", spec: { steps, tags: [] },
            validationStatus: r.status ?? "VALIDATED", validationReason: r.reason ?? null,
            generationMeta: { performance: true, ...(r.as ? { signedIn: true } : {}), ...(r.load ? { load: true, endpoint: r.load } : r.call ? { endpoint: r.call } : {}) },
        };
    })]));
    return outcome.outcome({
        projectId: "p", agentId: "performance", appModel: undefined as never,
        runs: runs.map((r) => ({ id: r.id, status: r.status ?? "COMPLETED" })) as never,
        p: { repo: { listTests: (_: string, f: { jobId: string }) => tests.get(f.jobId), listExecutions: (id: string) => executions.get(id) ?? [] }, sql: { all: async (_: string, id: string) => metrics.get(id) ?? [] } } as never,
    } as AgentOutcomeCtx);
}
const lcp = (v: number): Metric => ["lcp", v, 2500];
const names = (o: PerformanceOutcome) => o.pages.map((p) => `${p.path}${p.signedIn ? " signed in" : ""}`);

describe("the problems: one per kind, with its places", () => {
    it("a layout shift on two pages is one problem, and says to reserve space", async () => {
        const o = await of([{ id: "j", rows: [
            { page: "/", status: "NEEDS_REVIEW", reason: PAGE_FAIL, metrics: [lcp(200), ["cls", 0.123, 0.1, "score"]] },
            { page: "/products", status: "NEEDS_REVIEW", reason: PAGE_FAIL, metrics: [lcp(250), ["cls", 0.15, 0.1, "score"]] },
            { page: "/about", metrics: [lcp(180), ["cls", 0, 0.1, "score"]] },
        ] }]);
        expect(o.problems).toHaveLength(1);
        expect(o.problems![0]).toMatchObject({ kind: "cls", title: "Content jumps while the page loads", severity: "low" });
        expect(o.problems![0]!.places.map((p) => p.name)).toEqual(["/products", "/"]); // worst first
        expect(o.problems![0]!.fix).toMatch(/^Reserve space for images, banners and embeds/);
        expect(outcome.headline(o)).toBe("3 pages timed, 1 thing to fix");
    });

    it("keeps apart a slow call, a call that fails and a call that struggles under load, worst first", async () => {
        const o = await of([{ id: "j", rows: [
            { call: "GET /slow", status: "NEEDS_REVIEW", reason: "API speed check failed: 1 measurement is over budget for this endpoint (20 requests, one at a time)\n- [low] x", metrics: [["p95", 1200, 1000]] },
            { call: "GET /broken", status: "NEEDS_REVIEW", reason: "API speed check failed: 1 problem: this endpoint fails instead of answering (HTTP 500)\n- [high] It answered HTTP 500 on request 2", metrics: [] },
            { load: "GET /busy", status: "NEEDS_REVIEW", reason: "Load check failed: the endpoint struggled at 10 users at once (it coped with 5)\n- [medium] x", metrics: [["load_p95", 1500, 1000]] },
        ] }]);
        expect(o.problems!.map((p) => [p.kind, p.severity, p.places.map((x) => x.name)])).toEqual([["call-error", "high", ["GET /broken"]], ["load", "medium", ["GET /busy"]], ["call", "low", ["GET /slow"]]]);
    });
});

describe("a server error in the speed check", () => {
    const REASON = "API speed check failed: 1 problem: this endpoint fails instead of answering (HTTP 500)\n- [high] It answered HTTP 500 on request 2";
    it("is called a server error, never slow: the test's severity and the exported result", () => {
        const spec = TestSpecSchema.parse({ testId: "API-001", title: "GET /broken: responds quickly", kind: "api", type: "performance", source: { origin: "performance-check" }, steps: [{ action: "request", method: "GET", path: "/broken", auth: "default" }, { action: "assertResponse", check: "latency" }] });
        expect(assessSeverity(spec, "NEEDS_REVIEW", REASON)).toEqual({ severity: "high", basis: "server error (5xx)" });
        expect(assessSeverity(spec, "NEEDS_REVIEW", "API speed check failed: 1 measurement is over budget for this endpoint\n- [low] x")).toEqual({ severity: "low", basis: "API endpoint answers slowly" });
        expect([categorize(REASON), categorize("API speed check failed: 1 measurement is over budget")]).toEqual(["server-error", "performance"]);
        // Its advice is the server's log, not slow database queries.
        const failed = (error: string) => latencyFinding(spec, { status: "failed", error, steps: [] } as never);
        expect(failed(REASON)).toMatch(/How to fix: Look in the server’s log/);
        expect(failed("API speed check failed: 1 measurement is over budget for this endpoint\n- [low] x")).toMatch(/How to fix: Look at what the endpoint does per request/);
    });
});

describe("one row per page, whichever run checked it", () => {
    it("a page timed signed in by the newest run is not listed again as an older run saw it", async () => {
        const o = await of([{ id: "new", rows: [{ page: "/account", as: "the default account", metrics: [lcp(300)] }] }, { id: "old", rows: [{ page: "/account", metrics: [lcp(100)] }, { page: "/help", metrics: [lcp(90)] }] }]);
        expect(names(o)).toEqual(["/account signed in", "/help"]);
    });

    it("the same page timed as two accounts is two rows: one account's slow page is not hidden by the other's", async () => {
        const o = await of([{ id: "j", rows: [{ page: "/orders", as: "the default account", metrics: [lcp(300)] }, { page: "/orders", as: "admin", status: "NEEDS_REVIEW", reason: PAGE_FAIL, metrics: [lcp(5000)] }] }]);
        expect(o.pages).toHaveLength(2);
        expect(o.problems![0]!.places.map((p) => p.name)).toEqual(["/orders (signed in as admin)"]);
    });

    it("an older run's check with no timing is gone once a newer run made its own; its timings stay", async () => {
        const o = await of([{ id: "new", rows: [{ call: "GET /a", metrics: [["p95", 50, 1000]] }] }, { id: "old", rows: [{ call: "GET /api/live/events", status: "FAILED_VALIDATION", reason: DETAILS_EXPIRED }, { call: "GET /b", metrics: [["p95", 60, 1000]] }] }]);
        expect(o.calls.map((c) => c.endpoint)).toEqual(["GET /a", "GET /b"]);
        expect(o.notMeasured).toEqual([]);
    });

    it("a check still to come is not \"not measured\", and a run that ended before it leaves the older timing", async () => {
        const old = { id: "old", rows: [{ page: "/", metrics: [lcp(200)] }] };
        const rows: Row[] = [{ page: "/", status: "PENDING" }, { page: "/new", status: "PENDING" }, { page: "/done", metrics: [lcp(100)] }];
        const working = await of([{ id: "new", status: "VALIDATING", rows }, old]);
        expect(names(working)).toEqual(["/", "/done"]);
        const ended = await of([{ id: "new", status: "FAILED", rows }, old]);
        expect(ended.pages.map((p) => [p.path, p.verdict])).toEqual([["/", "within"], ["/done", "within"], ["/new", "not-measured"]]);
        expect(ended.notMeasured!.map((g) => g.cause)).toEqual(["stopped"]);
    });
});

describe("what was not timed: why, and what to do", () => {
    it("groups by cause", async () => {
        const o = await of([{ id: "j", rows: [
            { page: "/account", as: "the default account", status: "FAILED_VALIDATION", reason: "Could not sign in as the default account: the sign-in form was still shown after the sign-in details were submitted." },
            { page: "/cart", as: "the default account", status: "FAILED_VALIDATION", reason: "Could not sign in as the default account: the sign-in form was still shown after the sign-in details were submitted." },
            { load: "GET /api/me", reason: "Load check skipped: a single request answered HTTP 401, so the endpoint was not put under load." },
            { call: "GET /api/search", reason: "Speed check stopped: the endpoint limits how often it can be called (HTTP 429) and answered 429 after 3 requests, so its speed was not measured." },
        ] }]);
        expect(o.notMeasured!.map((g) => [g.cause, g.items.map((i) => i.name)])).toEqual([["sign-in", ["/account (signed in)", "/cart (signed in)"]], ["rate-limit", ["GET /api/search"]], ["call-sign-in", ["GET /api/me"]]]);
        expect(o.notMeasured!.find((g) => g.cause === "call-sign-in")!.fix).toContain("bearer token");
    });

    it("says a signed-in page could not sign in even when retention cut the reason: its failed step is kept", async () => {
        const o = await of([{ id: "j", rows: [{ page: "/account", as: "the default account", status: "FAILED_VALIDATION", reason: DETAILS_EXPIRED, failedStep: 1 }, { page: "/x", status: "FAILED_VALIDATION", reason: DETAILS_EXPIRED }] }]);
        expect(o.pages.find((p) => p.path === "/account")!.note).toMatch(/^Could not sign in as the default account/);
        expect(o.notMeasured!.map((g) => g.cause).sort()).toEqual(["expired", "sign-in"]);
    });

    it("a rate-limited or refused check stays \"not measured\" once retention cut its note, though it holds a few answers", async () => {
        const note = async (run: (attach: (n: string, b: string) => void) => Promise<void>) => {
            let text = "";
            await run((n, b) => void (n === "notes" && (text = JSON.parse(b)[0])));
            return expiredReason(text);
        };
        let sent = 0;
        const limited = await note((attach) => loadLatencyRuntime().latencyAssert(async () => ({ status: ++sent > 3 ? 429 : 200 }), undefined, attach));
        const refused = await note((attach) => loadLatencyRuntime().latencyAssert(async () => ({ status: 401 }), undefined, attach, 401));
        const unloaded = await note((attach) => loadLoadRuntime().loadAssert(async () => ({ status: 401 }), undefined, attach, 401));
        const loadLimited = await note((attach) => loadLoadRuntime().loadAssert(async () => ({ status: 429 }), "users:2 seconds:2", attach, 200));
        const o = await of([{ id: "j", rows: [
            { call: "GET /limited", reason: limited, metrics: [["p50", 20], ["max", 30]] },
            { call: "GET /refused", reason: refused },
            { load: "GET /refused", reason: unloaded },
            { load: "GET /limited", reason: loadLimited, metrics: [["load_users", 2, undefined, "users"], ["load_p95", 20, 1000]] },
        ] }]);
        expect([...o.calls, ...o.load].map((c) => [c.endpoint, c.verdict, c.metrics.length])).toEqual([["GET /limited", "not-measured", 0], ["GET /refused", "not-measured", 0], ["GET /refused", "not-measured", 0], ["GET /limited", "not-measured", 0]]);
    });
});

describe("the load check's three places", () => {
    const ep = (path: string, statuses: number[]) => ({ method: "GET", path, origin: "http://shop.test", statuses, queryParams: [], source: "openapi", usedIn: [], spec: { tags: [], parameters: [], responses: [], security: [] } }) as unknown as ApiEndpointModel;
    const eps = [ep("/api/me", [200, 401]), ep("/api/a", [200]), ep("/api/b", [200]), ep("/api/c", [200])];
    const paths = (o: { hasCredential?: boolean }) => generateLoadSpecs(eps, o).map((d) => (d.steps[0] as { path: string }).path);
    it("with no credential go to calls that do not answer 401 first; with one the order stays", () => {
        expect(paths({})).toEqual(["/api/a", "/api/b", "/api/c"]);
        expect(paths({ hasCredential: true })).toEqual(["/api/me", "/api/a", "/api/b"]);
        expect(generateLoadSpecs(eps.slice(0, 1), {})).toHaveLength(1);
    });
});

describe("the page rates a measurement as the check that made it did", () => {
    /** What the page says of one over-budget row with these metrics. */
    const shown = (list: "pages" | "calls" | "load", metrics: unknown[]) =>
        problemsOf({ pages: [], calls: [], load: [], [list]: [{ testId: "t", jobId: "j", path: "/", endpoint: "GET /a", title: "t", signedIn: false, verdict: "over", note: null, metrics }] } as unknown as PerformanceOutcome)[0]?.severity;
    const over = Array.from({ length: 80 }, (_, i) => 1 + (i + 1) / 20); // 1.05 to 5 times the budget: past every threshold

    it.each(Object.keys(PERF_GOOD) as Array<keyof typeof PERF_GOOD>)("page speed: %s, at the usual budget and at one of the project's own", async (metric) => {
        const rated = new Set<string>();
        for (const own of [false, true]) {
            const budget = PERF_GOOD[metric] * (own ? 1.5 : 1);
            for (const times of over) {
                const value = budget * times;
                const load = {
                    addInitScript: async () => undefined, goto: async () => undefined, waitForLoadState: async () => undefined, waitForTimeout: async () => undefined, close: async () => undefined,
                    on: (_: string, finished: (r: unknown) => void) => {
                        const requests = metric === "requests" ? Math.round(value) : 1;
                        for (let i = 0; i < requests; i++) finished({ sizes: async () => ({ responseBodySize: metric === "weight" ? value : 0, responseHeadersSize: 0 }) });
                    },
                    evaluate: async () => ({ ttfb: 1, fcp: 1, lcp: 1, tbt: 0, load: 1, ...(metric in { ttfb: 1, fcp: 1, lcp: 1, tbt: 1 } ? { [metric]: value } : {}), shifts: metric === "cls" ? [[0, value]] : [] }),
                };
                const page = { url: () => "https://app.test/", context: () => ({ browser: () => null, newPage: async () => load }) };
                let metrics: unknown[] = [];
                const error = await loadPerfRuntime().pageSpeedAssert(page as never, own ? `${metric}:${budget}` : undefined, (_, body) => void (metrics = JSON.parse(body))).then(() => "", (e: Error) => e.message);
                const severity = reasonSeverity(error, PERFORMANCE_FAILURE_PREFIX);
                expect(severity, `${metric} ${value}: ${error}`).toBeDefined();
                expect(shown("pages", metrics), `${metric} ${value} (budget ${budget})`).toBe(severity);
                rated.add(severity!);
            }
        }
        expect([...rated].sort()).toEqual(metric === "weight" || metric === "requests" ? ["low"] : ["high", "low", "medium"]);
    });

    it("API speed", async () => {
        let now = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        const rated = new Set<string>();
        try {
            for (const budget of [1000, 400]) {
                for (const times of over.filter((x) => x <= 4)) {
                    let metrics: unknown[] = [];
                    const error = await loadLatencyRuntime().latencyAssert(async () => ((now += budget * times), { status: 200 }), `p95:${budget}`, (_, body) => void (metrics = JSON.parse(body))).then(() => "", (e: Error) => e.message);
                    const severity = reasonSeverity(error, LATENCY_FAILURE_PREFIX);
                    expect(severity, error).toBeDefined();
                    expect(shown("calls", metrics), `${budget * times} ms (budget ${budget})`).toBe(severity);
                    rated.add(severity!);
                }
            }
        } finally {
            clock.mockRestore();
        }
        expect([...rated].sort()).toEqual(["high", "low", "medium"]);
    });

    it("the load check: slow answers, failed requests, and both", () => {
        const { loadProblems } = new Function(`${LOAD_HELPER_SOURCE}\nreturn { loadProblems };`)() as { loadProblems(b: unknown, st: unknown): Array<{ severity: string }> };
        const budget = { p95: 1000, errors: 1 };
        const rated = new Set<string>();
        for (const p95 of [100, 1100, 9000]) {
            for (let tenths = 0; tenths <= 200; tenths++) {
                const errorPercent = tenths / 10;
                const lines = loadProblems(budget, { times: [1], p50: 1, p95, max: p95, errorPercent, errors: tenths, done: 1000, s5xx: tenths, net: 0 });
                if (!lines.length) continue;
                const severity = lines.some((l) => l.severity === "high") ? "high" : lines.some((l) => l.severity === "medium") ? "medium" : "low";
                expect(shown("load", [{ metric: "load_error_rate", value: errorPercent, budget: budget.errors }, { metric: "load_p95", value: p95, budget: budget.p95 }]), `${errorPercent}% failed, ${p95} ms`).toBe(severity);
                rated.add(severity);
            }
        }
        expect([...rated].sort()).toEqual(["low", "medium"]);
    });
});
