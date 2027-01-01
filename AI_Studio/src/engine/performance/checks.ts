/**
 * Page speed checks: how fast a page loads, judged against budgets (no LLM).
 *
 * Same shape as the health checks: `PERF_HELPER_SOURCE` is plain JavaScript that the Playwright generator pastes
 * into every script containing a `pageSpeed` assert (so a downloaded script runs on its own), and
 * `loadPerfRuntime()` compiles the very same text for the live interpreter and for tests.
 *
 * The assert's `expected` is an optional space-separated list of overrides: "lcp:2500 fcp:1800 ttfb:800 cls:0.1 tbt:200 (times take ms or s, weight kb or mb; budgets.ts)
 * weight:3000000 requests:100 slow-4g". Defaults are Google's "good" Core Web Vitals thresholds (plus a page weight and
 * request-count budget). `slow-4g` throttles network and CPU (Chromium only). `signed-in` carries the session of the page
 * under test (cookies + local storage) into the fresh measurement contexts, for pages that sit behind a login
 * (see ../identity/signed-in.ts); without it the measurements are made as a visitor.
 *
 * Measuring: each of 3 fresh loads happens in its own new browser context (no cache), the median of each metric is
 * used, and the values are attached to the run as "metrics" whether or not a budget was exceeded — that is the history.
 *
 * Severity (per line, "- [severity] ..."): beyond Google's "poor" threshold -> medium; twice that -> high; over the
 * "good" budget but not "poor" -> low; page weight / request count -> always low.
 */
import type { Page } from "@playwright/test";
import { guardedContext } from "../discovery/guard-proxy.js";
import { budgetValueSource, timeTextSource } from "./budgets.js";
import { RESTORE_SESSION_STORAGE_SOURCE } from "../auth/storage-state.js";

/** First words of every page-speed failure; the finding classifier keys on it. */
export const PERFORMANCE_FAILURE_PREFIX = "Page speed check failed:";

export const PERF_METRICS = ["ttfb", "fcp", "lcp", "cls", "tbt", "load", "weight", "requests"] as const;
export type PerfMetric = (typeof PERF_METRICS)[number];

export interface PerfSample {
    metric: PerfMetric;
    value: number;
    unit: "ms" | "score" | "bytes" | "count";
    /** The budget this value was compared with (absent for metrics that have none, e.g. load time). */
    budget?: number;
}

// tbt: Total Blocking Time, the lab stand-in for INP (Lighthouse mobile: good 200 ms, poor 600 ms).
export const PERF_GOOD = { lcp: 2500, fcp: 1800, ttfb: 800, cls: 0.1, tbt: 200, weight: 3_000_000, requests: 100 } as const;
export const PERF_POOR = { lcp: 4000, fcp: 3000, ttfb: 1800, cls: 0.25, tbt: 600 } as const;
export const PERF_RUNS = 3;
/** The generated test's time limit: each of the PERF_RUNS loads may take its own 60 s (plus the quiet-network wait), after the page was opened. */
export const PERF_TEST_TIMEOUT_MS = 240_000;

export const PERF_HELPER_SOURCE = String.raw`const PERF_PREFIX = ${JSON.stringify(PERFORMANCE_FAILURE_PREFIX)};
const PERF_GOOD = ${JSON.stringify(PERF_GOOD)};
const PERF_POOR = ${JSON.stringify(PERF_POOR)};
const PERF_RUNS = ${PERF_RUNS};
${budgetValueSource("perfValue")}
${timeTextSource("perfTime")}
const PERF_RESTORE_SESSION = ${JSON.stringify(RESTORE_SESSION_STORAGE_SOURCE)};

function perfParse(spec) {
    const budgets = Object.assign({}, PERF_GOOD);
    let throttle = false;
    for (const tok of String(spec == null ? "" : spec).split(/[\s,;]+/).filter(Boolean)) {
        if (tok.toLowerCase() === "slow-4g") { throttle = true; continue; }
        const m = /^(lcp|fcp|ttfb|cls|tbt|weight|requests)[:=](\S+)$/i.exec(tok);
        const v = m ? perfValue(m[1], m[2]) : NaN;
        if (isFinite(v)) budgets[m[1].toLowerCase()] = v;
    }
    return { budgets, throttle };
}
function perfMedian(xs) {
    const s = xs.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
}
/**
 * Cumulative Layout Shift as the web metric defines it: the worst burst of shifts ([startTime, value] pairs, in time order), a burst
 * ending at a gap of 1 s or more or after 5 s; shifts far apart are not added up.
 */
function perfCls(shifts) {
    let worst = 0, sum = 0, first = -Infinity, last = -Infinity;
    for (const [t, v] of shifts) {
        if (t - last >= 1000 || t - first > 5000) { sum = 0; first = t; }
        sum += v;
        last = t;
        worst = Math.max(worst, sum);
    }
    return worst;
}
function perfBytes(b, other) {
    const text = (x) => (x >= 1048576 ? (x / 1048576).toFixed(1) + " MB" : Math.round(x / 1024) + " KB");
    // As perfTime: never "2.9 MB (budget 2.9 MB)" for a page over its budget.
    return other !== undefined && text(b) === text(other) && Math.round(b / 1024) !== Math.round(other / 1024) ? Math.round(b / 1024) + " KB" : text(b);
}

/**
 * One cold load of url in a brand-new browser context (so nothing is cached). With a signed-in session (cookies, local storage and
 * IndexedDB captured from the test's own page, and its sessionStorage put back before the site's code runs) the new context starts
 * signed in; without one it starts as a visitor.
 */
async function perfMeasure(page, url, throttle, state, ownPageHasSignInForm, session) {
    const browser = page.context().browser();
    const ctx = browser ? await guardedContext(browser, { viewport: page.viewportSize() || { width: 1280, height: 800 }, ignoreHTTPSErrors: true, ...(state ? { storageState: state } : {}) }) : page.context();
    if (browser && session && session.items.length) await ctx.addInitScript({ content: "(" + PERF_RESTORE_SESSION + ")(" + JSON.stringify([session]) + ");" });
    const p = await ctx.newPage();
    try {
        if (throttle) {
            try {
                const cdp = await ctx.newCDPSession(p);
                await cdp.send("Network.enable");
                await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 });
                await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
            } catch (e) { /* not Chromium: measured unthrottled */ }
        }
        // Long tasks are not buffered for a late observer: collected from the first script on (Total Blocking Time).
        await p.addInitScript(() => {
            window.__perfLongTasks = [];
            try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__perfLongTasks.push([e.startTime, e.duration]); }).observe({ type: "longtask" }); } catch (e) { /* unsupported */ }
        });
        // Bytes and requests as the browser fetched them: resource timing reports 0 bytes for another host's file sent without
        // Timing-Allow-Origin (images on a CDN) and keeps only 250 entries.
        const sizes = [];
        p.on("requestfinished", (r) => sizes.push(r.sizes().then((z) => z.responseBodySize + z.responseHeadersSize, () => 0)));
        await p.goto(url, { waitUntil: "load", timeout: 60000 });
        await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => undefined);
        await p.waitForTimeout(800);
        // A carried session that the app did not accept would silently measure the sign-in page instead of the page under test.
        if (state && !ownPageHasSignInForm && (await p.locator("input[type=password]:visible").count()) > 0) {
            throw new Error("The signed-in session was not accepted in a fresh browser (it showed the sign-in form instead of the page), so the speed of the page could not be measured.");
        }
        const timings = await p.evaluate(() => new Promise((resolve) => {
            let lcp = 0;
            const shifts = [];
            const o1 = new PerformanceObserver((l) => { for (const e of l.getEntries()) lcp = e.startTime; });
            const o2 = new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) shifts.push([e.startTime, e.value]); });
            try { o1.observe({ type: "largest-contentful-paint", buffered: true }); } catch (e) { /* unsupported */ }
            try { o2.observe({ type: "layout-shift", buffered: true }); } catch (e) { /* unsupported */ }
            // Buffered entries are delivered asynchronously; give them a moment.
            setTimeout(() => {
                const nav = performance.getEntriesByType("navigation")[0];
                const fcp = performance.getEntriesByName("first-contentful-paint")[0];
                // Each long task's time over 50 ms, after the first content is shown (Lighthouse's TBT, up to this moment instead of TTI).
                const tasks = window.__perfLongTasks;
                const tbt = fcp && Array.isArray(tasks) ? tasks.reduce((n, t) => n + (t[0] + t[1] > fcp.startTime ? Math.max(0, t[0] + t[1] - Math.max(t[0], fcp.startTime) - 50) : 0), 0) : null;
                resolve({
                    ttfb: nav ? Math.max(0, nav.responseStart - nav.startTime) : null,
                    fcp: fcp ? fcp.startTime : null,
                    lcp: lcp > 0 ? lcp : null,
                    shifts: shifts,
                    tbt: tbt,
                    load: nav && nav.loadEventEnd > 0 ? nav.loadEventEnd : null,
                });
            }, 150);
        }));
        const bytes = await Promise.all(sizes);
        const shifts = timings.shifts.slice().sort((a, b) => a[0] - b[0]);
        delete timings.shifts;
        return Object.assign(timings, { cls: perfCls(shifts), weight: bytes.reduce((n, b) => n + b, 0), requests: bytes.length });
    } finally {
        await p.close().catch(() => undefined);
        if (browser) await ctx.close().catch(() => undefined);
    }
}

/**
 * Measure the page 3 times (cold), take the median of each metric, report values through attach("metrics", json),
 * and fail with one line per metric over its budget. attach may be omitted.
 */
async function pageSpeedAssert(page, spec, attach) {
    const { budgets, throttle } = perfParse(spec);
    const url = page.url();
    // "signed-in" in the spec: carry this page's session (cookies, local storage) into every fresh measurement context.
    const signedIn = /(^|[\s,;])signed-in($|[\s,;])/i.test(String(spec == null ? "" : spec));
    // IndexedDB too (Firebase-style sign-ins keep their token there), and sessionStorage, which a storage state does not hold
    // (MSAL-style sign-ins keep their token there): without them the fresh contexts would open the sign-in page.
    const state = signedIn ? await page.context().storageState({ indexedDB: true }) : undefined;
    const session = signedIn ? await page.evaluate(() => ({ origin: location.origin, items: Object.keys(sessionStorage).map((name) => ({ name, value: sessionStorage.getItem(name) })) })).catch(() => undefined) : undefined;
    const ownPageHasSignInForm = signedIn ? (await page.locator("input[type=password]:visible").count()) > 0 : false;
    const runs = [];
    for (let i = 0; i < PERF_RUNS; i++) runs.push(await perfMeasure(page, url, throttle, state, ownPageHasSignInForm, session));
    const median = (k) => {
        const xs = runs.map((r) => r[k]).filter((v) => typeof v === "number" && isFinite(v));
        return xs.length ? perfMedian(xs) : null;
    };
    const UNIT = { ttfb: "ms", fcp: "ms", lcp: "ms", cls: "score", tbt: "ms", load: "ms", weight: "bytes", requests: "count" };
    const samples = [];
    for (const k of ["ttfb", "fcp", "lcp", "cls", "tbt", "load", "weight", "requests"]) {
        const v = median(k);
        if (v === null) continue;
        const s = { metric: k, value: k === "cls" ? Math.round(v * 1000) / 1000 : Math.round(v), unit: UNIT[k] };
        if (budgets[k] !== undefined) s.budget = budgets[k];
        samples.push(s);
    }
    if (attach) await attach("metrics", JSON.stringify(samples));

    const sev = (k, v) => {
        if (k === "weight" || k === "requests") return "low";
        const poor = budgets[k] === PERF_GOOD[k] ? PERF_POOR[k] : budgets[k] * 1.6;
        if (v >= poor * 2) return "high";
        if (v >= poor) return "medium";
        return "low";
    };
    const WORDS = {
        lcp: (v, b) => "Main content appears after " + perfTime(v, b) + " (aim for under " + perfTime(b, v) + ")",
        fcp: (v, b) => "Nothing is shown for " + perfTime(v, b) + " (aim for under " + perfTime(b, v) + ")",
        ttfb: (v, b) => "The server takes " + perfTime(v, b) + " to start responding (aim for under " + perfTime(b, v) + ")",
        cls: (v, b) => "The layout shifts while loading, by " + v + " (aim for under " + b + ")",
        tbt: (v, b) => "Scripts keep the page from answering taps and typing for " + perfTime(v, b) + " after it first shows (aim for under " + perfTime(b, v) + ")",
        weight: (v, b) => "The page downloads " + perfBytes(v, b) + " (budget " + perfBytes(b, v) + ")",
        requests: (v, b) => "The page makes " + v + " requests (budget " + b + ")",
    };
    const lines = [];
    for (const s of samples) {
        if (s.budget === undefined || s.value <= s.budget || !WORDS[s.metric]) continue;
        lines.push("- [" + sev(s.metric, s.value) + "] " + WORDS[s.metric](s.value, s.budget));
    }
    if (lines.length === 0) return;
    throw new Error(PERF_PREFIX + " " + lines.length + (lines.length === 1 ? " measurement is" : " measurements are") + " over budget on this page (median of " + PERF_RUNS + " fresh loads" + (throttle ? ", slow 4G" : "") + ")\n" + lines.join("\n"));
}
`;

export interface PerfRuntime {
    pageSpeedAssert(page: Page, spec: string | undefined, attach?: (name: string, body: string) => Promise<void> | void): Promise<void>;
    perfParse(spec: string | undefined): { budgets: Record<string, number>; throttle: boolean };
    perfMedian(xs: number[]): number;
    perfCls(shifts: Array<[number, number]>): number;
}

let runtime: PerfRuntime | undefined;

/** The exact helper the generated scripts carry, compiled for use inside the engine and in tests. */
export function loadPerfRuntime(): PerfRuntime {
    // In the engine a fresh context keeps to the engine's address guard; a script carries its own guardedContext (spec/run-address.ts).
    runtime ??= new Function("guardedContext", `${PERF_HELPER_SOURCE}\nreturn { pageSpeedAssert, perfParse, perfMedian, perfCls };`)(guardedContext) as PerfRuntime;
    return runtime;
}

/** Live (interpreter) execution of a page-speed assert. */
export async function runPageSpeed(page: Page, spec: string | undefined): Promise<void> {
    await loadPerfRuntime().pageSpeedAssert(page, spec);
}

/** How to fix each metric that went over budget, in plain words (appended to a finding's reason, only for the metrics that failed). */
export const PERFORMANCE_ADVICE = {
    ttfb: "Slow server response: cache or speed up the page's backend.",
    fcp: "Nothing shown at first: reduce render-blocking scripts and styles, and defer what is not needed first.",
    lcp: "Slow main content: compress and size images, load the main image or text early, and reduce render-blocking scripts and styles.",
    tbt: "Busy with scripts: split long scripts, defer third-party code, and do less work at start-up.",
    cls: "Layout shifts: reserve space for images, banners and embeds (give them a fixed size), and avoid inserting content above what is already shown.",
    weight: "Heavy page: compress, lazy-load and remove unused code and images.",
    requests: "Many requests: bundle small files, lazy-load what is below the fold, and drop unused third-party tags.",
} as const satisfies Partial<Record<PerfMetric, string>>;

export const PERFORMANCE_BASIS = "page loads slowly";
