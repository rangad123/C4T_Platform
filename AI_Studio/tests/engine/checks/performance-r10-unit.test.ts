/**
 * Round 10, lane performance: a slow page or endpoint is reported as slow instead of running out of time, a signed-in page whose
 * session lives in sessionStorage or IndexedDB is measured signed in, a check that passed without measuring reads "not measured"
 * (never "within budget"), and a value over its budget never prints the same as the budget. Browser-free: the real helpers on stand-in
 * pages and a fake clock, the real generators, outcome and report builders on scripted rows.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PERF_RUNS, loadPerfRuntime } from "../../../src/engine/performance/checks.js";
import { generateLatencySpecs, loadLatencyRuntime } from "../../../src/engine/performance/latency.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ApiEndpointModel } from "../../../src/engine/understanding/app-model.js";
import { outcome as performanceOutcome, type PerformanceOutcome } from "../../../src/platform/agent-outcomes/performance.js";
import type { AgentOutcomeCtx } from "../../../src/platform/agent-outcomes/types.js";
import type { JobRow, TestRow } from "../../../src/platform/repo.js";
import type { EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { performanceSections } from "../../../src/platform/reports/sections/performance.js";
import { runScripts } from "../../../src/engine/validation/runner.js";
import { formatValue } from "../../../web/src/features/performance/performance.js";

afterEach(() => void vi.useRealTimers());

/** The time limit the generated test gives itself (Playwright's default is 60 s when it sets none). */
const limitOf = (script: string, call: string) => {
    const m = new RegExp(`test\\.setTimeout\\(Math\\.max\\(test\\.info\\(\\)\\.timeout, (\\d+)\\)\\);\\s*await ${call}`).exec(script);
    return m ? Number(m[1]) : 60_000;
};

describe("a slow endpoint is reported as slow, not timed out", () => {
    it("an endpoint answering in 6 s each time gets a high finding within the time its test is given", async () => {
        const spec = TestSpecSchema.parse({ testId: "API-001", title: "GET /api/report: responds quickly", kind: "api", type: "performance", source: { origin: "performance-check" }, steps: [{ action: "request", method: "GET", path: "/api/report", auth: "default" }, { action: "assertResponse", check: "latency" }] });
        const limit = limitOf(renderScript(spec, "playwright-api", { baseUrl: "http://app.test" }).content, "latencyAssert");
        vi.useFakeTimers({ toFake: ["Date"] });
        const begin = Date.now();
        vi.setSystemTime(begin + 6000); // the test's own request, before the check
        const send = async () => (vi.setSystemTime(Date.now() + 6000), { status: 200 });
        const error = await loadLatencyRuntime().latencyAssert(send, undefined).then(() => undefined, (e: Error) => e.message);
        expect(error).toMatch(/^API speed check failed:/);
        expect(error).toContain("[high]");
        expect(Date.now() - begin).toBeLessThanOrEqual(limit);
    });

    it("says how many times it calls the endpoint when the budgets change that", () => {
        const ep = { method: "GET", path: "/api/items", source: "traffic", statuses: [200], requiresAuth: false, examplePath: "/api/items" } as unknown as ApiEndpointModel;
        expect(generateLatencySpecs([ep], { maxEndpoints: 1, budgets: "runs:10" })[0]!.description).toMatch(/^Calls the endpoint 10 times/);
    });
});

describe("a slow page is reported as slow, not timed out", () => {
    it("the page speed test has time for its 3 fresh loads, each allowed 60 s plus the quiet-network wait, after the page was opened", () => {
        const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Page loads quickly (/)", kind: "web", type: "performance", source: { origin: "performance-check" }, steps: [{ action: "navigate", url: "/" }, { action: "assert", check: "pageSpeed" }] });
        const limit = limitOf(renderScript(spec, "playwright", { baseUrl: "http://app.test" }).content, "pageSpeedAssert");
        expect(limit).toBeGreaterThanOrEqual(30_000 + PERF_RUNS * (60_000 + 5_000 + 950));
    });
});

describe("the run's total limit", () => {
    it("gives a script that sets a longer limit of its own that long, so one slow page does not end the run for the others", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-run-limit-"));
        const script = (testId: string, body: string) => ({ testId, filename: `${testId}.spec.ts`, content: `import { test } from "@playwright/test";\ntest("${testId}", async () => { ${body} });\n` });
        try {
            await runScripts(dir, [script("WEB-001", "test.setTimeout(Math.max(test.info().timeout, 240000));"), script("WEB-002", ""), script("WEB-003", "test.setTimeout(30_000);")], { baseUrl: "http://127.0.0.1:9", headless: true }, { workers: 1 });
            const config = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((d) => d.startsWith("run-"))!, "playwright.config.ts"), "utf8");
            // 240 s + 60 s + 60 s, less the 30 s Playwright stops before the kill timer.
            expect(Number(/globalTimeout: (\d+)/.exec(config)![1])).toBe(330_000);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 120_000);
});

// ── a stand-in browser for the page speed helper ─────────────────────────────────────────────────────────────────────────
const ORIGIN = "https://app.test";
/** A Storage stand-in: its keys are its own properties (Object.keys works on it), its methods are not. */
function storage(items: Record<string, string> = {}) {
    const s: Record<string, string> = { ...items };
    Object.defineProperty(s, "getItem", { value: (k: string) => (k in s ? s[k] : null) });
    Object.defineProperty(s, "setItem", { value: (k: string, v: string) => void (s[k] = String(v)) });
    return s;
}
interface Load { lcp: number; weight: number }
/**
 * The page under test, and the browser the helper opens its fresh contexts in. A fresh page is signed in when `signedIn` says so from
 * what the context was given (its storage state, and the sessionStorage its init scripts put back); otherwise it shows a sign-in form.
 */
function stand(o: { session?: Record<string, string>; signedIn?: (state: any, session: Record<string, string>) => boolean; load?: Load }) {
    const contexts: any[] = [];
    const browser = {
        newContext: async (opts: any) => {
            const scripts: string[] = [];
            const ctx = {
                opts,
                addInitScript: async (s: { content: string }) => void scripts.push(s.content),
                newCDPSession: async () => ({ send: async () => undefined }),
                on: () => undefined,
                close: async () => undefined,
                newPage: async () => {
                    let shown = false;
                    let finished: ((r: { sizes(): Promise<{ responseBodySize: number; responseHeadersSize: number }> }) => void) | undefined;
                    return {
                        addInitScript: async () => undefined,
                        on: (_: string, f: typeof finished) => void (finished = f),
                        goto: async () => {
                            const ss = storage();
                            for (const c of scripts) vm.runInNewContext(c, { location: { origin: ORIGIN }, sessionStorage: ss });
                            shown = o.signedIn ? o.signedIn(opts.storageState, ss) : true;
                            finished?.({ sizes: async () => ({ responseBodySize: o.load?.weight ?? 1000, responseHeadersSize: 0 }) });
                        },
                        waitForLoadState: async () => undefined,
                        waitForTimeout: async () => undefined,
                        locator: () => ({ count: async () => (shown ? 0 : 1) }),
                        evaluate: async () => ({ ttfb: 100, fcp: 200, lcp: o.load?.lcp ?? 300, shifts: [], tbt: 0, load: 400 }),
                        close: async () => undefined,
                    };
                },
            };
            contexts.push(ctx);
            return ctx;
        },
    };
    const page = {
        url: () => `${ORIGIN}/dashboard`,
        viewportSize: () => ({ width: 1280, height: 800 }),
        locator: () => ({ count: async () => 0 }),
        evaluate: async (fn: () => unknown) => vm.runInNewContext(`(${fn.toString()})()`, { location: { origin: ORIGIN }, sessionStorage: storage(o.session) }),
        context: () => ({
            browser: () => browser,
            storageState: async (opts?: { indexedDB?: boolean }) => ({ cookies: [], origins: [{ origin: ORIGIN, localStorage: [], ...(opts?.indexedDB ? { indexedDB: [{ name: "firebaseLocalStorageDb", version: 1, stores: [] }] } : {}) }] }),
        }),
    };
    return { page, contexts };
}
const speed = async (page: unknown, spec?: string) => {
    const attached: Array<{ name: string; body: string }> = [];
    const error = await loadPerfRuntime().pageSpeedAssert(page as never, spec, (name, body) => void attached.push({ name, body })).then(() => undefined, (e: Error) => e.message);
    return { error, attached };
};

describe("a signed-in page is measured signed in, wherever the app keeps its session", () => {
    it("a session kept in sessionStorage (MSAL-style) is put back in each fresh load", async () => {
        const { page } = stand({ session: { "msal.idtoken": "t0k3n" }, signedIn: (_state, ss) => ss["msal.idtoken"] === "t0k3n" });
        const r = await speed(page, "signed-in");
        expect(r.error).toBeUndefined();
        expect(r.attached.map((a) => a.name)).toEqual(["metrics"]);
    });

    it("a session kept in IndexedDB (Firebase-style) is carried into each fresh load", async () => {
        const { page } = stand({ signedIn: (state) => Boolean(state?.origins?.some((x: any) => x.indexedDB?.length)) });
        const r = await speed(page, "signed-in");
        expect(r.error).toBeUndefined();
        expect(r.attached.map((a) => a.name)).toEqual(["metrics"]);
    });

    it("a visitor's measurement still carries no session", async () => {
        const { page, contexts } = stand({ session: { "msal.idtoken": "t0k3n" } });
        expect((await speed(page)).error).toBeUndefined();
        expect(contexts).toHaveLength(PERF_RUNS);
        for (const c of contexts) expect(c.opts.storageState).toBeUndefined();
    });
});

describe("a value over its budget never reads the same as the budget", () => {
    it("page speed: main content and page weight", async () => {
        const { page } = stand({ load: { lcp: 2540, weight: 3_050_000 } });
        const { error } = await speed(page);
        expect(error).toContain("Main content appears after 2540 ms (aim for under 2500 ms)");
        expect(error).toContain("The page downloads 2979 KB (budget 2930 KB)");
        // A clear difference keeps the short form.
        const far = await speed(stand({ load: { lcp: 3400, weight: 1000 } }).page);
        expect(far.error).toContain("Main content appears after 3.4 s (aim for under 2.5 s)");
    });

    it("API speed: the 95th percentile", async () => {
        let now = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        try {
            let i = 0;
            // warm-up, then 18 fast answers and 2 at 1040 ms: the 95th of 20 is 1040 ms.
            const error = await loadLatencyRuntime().latencyAssert(async () => ((now += i++ >= 19 ? 1040 : 100), { status: 200 }), undefined).then(() => undefined, (e: Error) => e.message);
            expect(error).toContain("95% of responses arrive within 1040 ms (budget 1000 ms)");
        } finally {
            clock.mockRestore();
        }
    });

    it("the page beside its budget in the app: 2540 ms, over the 2500 ms budget", () => {
        const m = { metric: "lcp", value: 2540, unit: "ms", budget: 2500 };
        expect([formatValue(m, m.budget), formatValue({ ...m, value: m.budget }, m.value)]).toEqual(["2540 ms", "2500 ms"]);
        expect(formatValue({ ...m, value: 3400 }, 2500)).toBe("3.4 s");
    });
});

// ── the outcome and the report ───────────────────────────────────────────────────────────────────────────────────────
const JOB = "job-1";
let n = 0;
function row(o: { endpoint: string; load?: boolean; status: TestRow["validationStatus"]; reason?: string }): TestRow {
    return { id: `t${++n}`, title: `${o.endpoint}: responds quickly`, kind: "api", validationStatus: o.status, validationReason: o.reason ?? null, spec: { steps: [] }, generationMeta: { performance: true, endpoint: o.endpoint, ...(o.load ? { load: true } : {}) } } as unknown as TestRow;
}
const AT = "2026-12-25T10:00:00.000Z";
const sample = (metric: string, value: number, unit = "ms", budget?: number) => ({ execution_id: "e1", metric, value, unit, budget: budget ?? null, at: AT });
function ctxOf(rows: Array<{ t: TestRow; metrics: ReturnType<typeof sample>[] }>): AgentOutcomeCtx {
    const by = new Map(rows.map((r) => [r.t.id, r.metrics]));
    return {
        projectId: "p",
        agentId: "performance",
        runs: [{ id: JOB } as JobRow],
        appModel: undefined as never,
        p: { repo: { listTests: () => rows.map((r) => r.t) }, sql: { all: async (_q: string, id: string) => by.get(id) ?? [] } } as never,
    };
}
const ev = {
    metric: (x: { testId: string; name: string }) => ({ id: `metric:${x.testId}:${x.name}` }),
    test: (x: { testId: string }) => ({ id: `test:${x.testId}` }),
} as unknown as EvidenceIndex;

describe("a check that passed without measuring is not measured, never within budget", () => {
    const fast = row({ endpoint: "GET /api/items", status: "VALIDATED" });
    const limited = row({ endpoint: "GET /api/search", status: "VALIDATED", reason: "Speed check stopped: the endpoint limits how often it can be called (HTTP 429) and answered 429 after 3 requests, so its speed was not measured." });
    const refused = row({ endpoint: "GET /api/me", status: "VALIDATED", reason: "Speed check skipped: the request answered HTTP 401, so the endpoint's normal speed was not measured (a refusal is answered quickly)." });
    const load = row({ endpoint: "GET /api/products", load: true, status: "VALIDATED", reason: "The endpoint limits how often it can be called (HTTP 429). Load was stopped after 4 requests to protect the application, so its speed under load was not measured." });
    const unconfirmed = row({ endpoint: "GET /api/list", load: true, status: "VALIDATED", reason: "The confirmation run was stopped by an HTTP 429 (rate limit) after 2 requests, so the first run's problems could not be confirmed." });
    const ctx = ctxOf([
        { t: fast, metrics: [sample("p50", 80), sample("p95", 120, "ms", 1000), sample("max", 150)] },
        // A few answers before the rate limit, and an earlier run's numbers for the refused one.
        { t: limited, metrics: [sample("p50", 90), sample("max", 95)] },
        { t: refused, metrics: [sample("p50", 70), sample("p95", 90, "ms", 1000), sample("max", 99)] },
        { t: load, metrics: [sample("load_users", 10, "users"), sample("load_p95", 40, "ms", 1000)] },
        { t: unconfirmed, metrics: [sample("load_users", 10, "users"), sample("load_p95", 1400, "ms", 1000)] },
    ]);

    it("in the outcome: the rate-limited and refused calls and the stopped or unconfirmed load checks, with the reason and no numbers", async () => {
        const o = (await performanceOutcome.outcome(ctx)) as PerformanceOutcome;
        const by = Object.fromEntries([...o.calls, ...o.load].map((c) => [c.endpoint, c]));
        expect(by["GET /api/items"]).toMatchObject({ verdict: "within" });
        for (const [endpoint, t] of [["GET /api/search", limited], ["GET /api/me", refused], ["GET /api/products", load], ["GET /api/list", unconfirmed]] as const) {
            expect(by[endpoint], endpoint).toMatchObject({ verdict: "not-measured", note: t.validationReason, metrics: [] });
        }
    });

    it("in the report: never 'all calls stayed within their time budget' when one was not measured, and the run is incomplete", async () => {
        const o = (await performanceOutcome.outcome(ctx)) as PerformanceOutcome;
        const calls = performanceSections.sections(o, ev).find((s) => s.id === "perf-calls")!;
        expect(calls.claims[0]!.text).toBe("1 call of 3 stayed within its time budget; 2 not measured.");
        expect(performanceSections.verdict(o)).toBe("incomplete");
    });

    it("in the report: a layout shift just over its budget is printed with its digits", () => {
        const page = { testId: "w1", path: "/", title: "/", signedIn: false, verdict: "over" as const, note: null, jobId: JOB, metrics: [{ metric: "cls", value: 0.104, unit: "score", budget: 0.1 }] };
        const f = performanceSections.findings({ runs: 1, pages: [page], calls: [], load: [] }, ev)[0]!;
        expect(f.claims.map((c) => c.text).join(" ")).toMatch(/0\.104, budget 0\.1\./);
    });
});
