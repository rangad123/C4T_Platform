/**
 * API latency checks: how long do a few safe GET endpoints take to answer? (no LLM)
 *
 * This is a latency check, NOT load testing. Requests go out strictly one at a time (never concurrently): one warm-up
 * request that is discarded, then `runs` measured ones (default 20; none is started after LATENCY_MAX_MS, so a very slow endpoint is
 * judged on fewer answers instead of running out of time). The endpoint is left alone at once if it answers
 * HTTP 429 (rate limited: noted, and the check passes) or 5xx (reported) — never hammered.
 *
 * `LATENCY_HELPER_SOURCE` is plain JavaScript pasted into every script containing a `latency` response check (so a
 * downloaded script runs on its own) and compiled for tests from the same text. The step's `expected` is an optional
 * list of overrides: "p95:1000 p50:400 max:3000 runs:20". Only p95 has a default budget (1 s).
 *
 * Severity per line: over budget by less than 1.5x -> low; at least 1.5x -> medium; at least 3x -> high.
 * Measured values are attached as "metrics" (p50, p95, max) so the history is kept like page speed. With fewer than 20 requests there
 * is no p95 (the 95th of fewer than 20 answers is the slowest one): the median and the slowest are reported, rated by the median.
 */
import type { DraftSpec } from "../api/test-specs.js";
import { fillPath, queryFor, withRequiredHeaders } from "../api/test-specs.js";
import type { Step, TestSpec } from "../spec/schema.js";
import type { ApiEndpointModel } from "../understanding/app-model.js";
import type { ScriptRun } from "../validation/runner.js";
import { reasonSeverity, stepFinding } from "../check-finding.js";
import { streamingReason } from "../api/documented-status.js";
import { UNSAFE_GET } from "../security/checks.js";
import { budgetValue, budgetValueSource, timeTextSource } from "./budgets.js";

/** First words of every latency failure; the finding classifier keys on it. */
export const LATENCY_FAILURE_PREFIX = "API speed check failed:";

export const LATENCY_DEFAULT_P95_MS = 1000;
/** 20: the fewest answers whose 95th percentile is not simply the slowest one (one slow answer then does not decide). */
export const LATENCY_DEFAULT_RUNS = 20;
/**
 * No new request is started after this long (warm-up included): a very slow endpoint is judged on the answers it gave, within the time
 * the generated test allows (LATENCY_TEST_TIMEOUT_MS: this, plus the test's own request and the last answer, each up to 30 s).
 */
export const LATENCY_MAX_MS = 100_000;
export const LATENCY_TEST_TIMEOUT_MS = 180_000;
/** The notes of a latency check that passed without measuring the endpoint's speed (skipped on a refusal, stopped by a rate limit). */
export const LATENCY_NOT_MEASURED = /^Speed check (?:skipped|stopped):/m;

export const LATENCY_HELPER_SOURCE = String.raw`const LATENCY_PREFIX = ${JSON.stringify(LATENCY_FAILURE_PREFIX)};
const LATENCY_MAX_MS = ${LATENCY_MAX_MS};
${budgetValueSource("latencyValue")}
${timeTextSource("latencyTime")}
function latencyParse(spec) {
    const b = { p95: ${LATENCY_DEFAULT_P95_MS}, runs: ${LATENCY_DEFAULT_RUNS} };
    for (const tok of String(spec == null ? "" : spec).split(/[\s,;]+/).filter(Boolean)) {
        const m = /^(p50|p95|max|runs)[:=](\S+)$/i.exec(tok);
        const v = m ? latencyValue(m[1], m[2]) : NaN;
        if (isFinite(v)) b[m[1].toLowerCase()] = v;
    }
    b.runs = Math.max(3, Math.min(30, Math.round(b.runs)));
    return b;
}
function latencyPercentile(sorted, p) {
    return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * Send the request one warm-up time and then b.runs measured times, strictly one after another. send() returns
 * { status }. Fails with one line per budget that was exceeded; metrics go to attach("metrics", json). probeStatus is the status of the
 * test's own request before this check: a refusal (401, 404) is answered quickly whatever the real endpoint costs, so nothing is measured.
 */
async function latencyAssert(send, spec, attach, probeStatus) {
    const b = latencyParse(spec);
    if (probeStatus >= 400 && probeStatus < 500 && probeStatus !== 429) {
        if (attach) await attach("notes", JSON.stringify(["Speed check skipped: the request answered HTTP " + probeStatus + ", so the endpoint's normal speed was not measured (a refusal is answered quickly)."]));
        return;
    }
    const times = [];
    const report = async () => {
        if (!attach || times.length === 0) return;
        const s = times.slice().sort((x, y) => x - y);
        const out = [
            { metric: "p50", value: Math.round(latencyPercentile(s, 50)), unit: "ms" },
            ...(s.length >= 20 ? [{ metric: "p95", value: Math.round(latencyPercentile(s, 95)), unit: "ms", budget: b.p95 }] : []),
            { metric: "max", value: Math.round(s[s.length - 1]), unit: "ms" },
        ];
        if (b.p50 !== undefined) out[0].budget = b.p50;
        if (b.max !== undefined) out[out.length - 1].budget = b.max;
        await attach("metrics", JSON.stringify(out));
    };
    const start = Date.now();
    let cut = false;
    for (let i = 0; i <= b.runs; i++) {
        if (i > 1 && Date.now() - start > LATENCY_MAX_MS) { cut = true; break; }
        const t0 = Date.now();
        const r = await send();
        const ms = Date.now() - t0;
        // A 429 is the limiter working, not slowness (as in the load check): noted, measuring stops, the check passes.
        if (r.status === 429) {
            await report();
            if (attach) await attach("notes", JSON.stringify(["Speed check stopped: the endpoint limits how often it can be called (HTTP 429) and answered 429 after " + i + (i === 1 ? " request" : " requests") + ", so its speed was not measured."]));
            return;
        }
        if (r.status >= 500) {
            await report();
            throw new Error(LATENCY_PREFIX + " 1 problem: this endpoint fails instead of answering (HTTP " + r.status + ")\n- [high] It answered HTTP " + r.status + " on request " + (i + 1) + "; measuring stopped there");
        }
        if (i > 0) times.push(ms);
    }
    await report();
    const sorted = times.slice().sort((x, y) => x - y);
    const p50 = latencyPercentile(sorted, 50);
    const p95 = latencyPercentile(sorted, 95);
    const max = sorted[sorted.length - 1];
    const sev = (v, budget) => (v >= budget * 3 ? "high" : v >= budget * 1.5 ? "medium" : "low");
    const lines = [];
    if (sorted.length >= 20 && p95 > b.p95) lines.push("- [" + sev(p95, b.p95) + "] 95% of responses arrive within " + latencyTime(p95, b.p95) + " (budget " + latencyTime(b.p95, p95) + "); typically " + latencyTime(p50) + ", slowest " + latencyTime(max));
    else if (sorted.length < 20 && max > b.p95) lines.push("- [" + sev(p50, b.p95) + "] The slowest of " + sorted.length + " requests took " + latencyTime(max, b.p95) + " and the typical (median) one " + latencyTime(p50) + " (budget " + latencyTime(b.p95, max) + " for 95% of responses); " + sorted.length + " requests are too few to tell how fast 95% of responses are");
    if (b.p50 !== undefined && p50 > b.p50) lines.push("- [" + sev(p50, b.p50) + "] The typical (median) response takes " + latencyTime(p50, b.p50) + " (budget " + latencyTime(b.p50, p50) + ")");
    if (b.max !== undefined && max > b.max) lines.push("- [" + sev(max, b.max) + "] The slowest of " + sorted.length + " requests took " + latencyTime(max, b.max) + " (budget " + latencyTime(b.max, max) + ")");
    if (lines.length === 0) return;
    throw new Error(LATENCY_PREFIX + " " + lines.length + (lines.length === 1 ? " measurement is" : " measurements are") + " over budget for this endpoint (" + sorted.length + " requests, one at a time" + (cut ? "; measuring stopped after " + Math.round(LATENCY_MAX_MS / 1000) + " s, the most a speed check may take" : "") + ")\n" + lines.join("\n"));
}
`;

export interface LatencyRuntime {
    latencyAssert(send: () => Promise<{ status: number }>, spec: string | undefined, attach?: (name: string, body: string) => Promise<void> | void, probeStatus?: number): Promise<void>;
    latencyParse(spec: string | undefined): { p95: number; p50?: number; max?: number; runs: number };
}

let runtime: LatencyRuntime | undefined;

/** The exact helper the generated scripts carry, compiled for use inside the engine and in tests. */
export function loadLatencyRuntime(): LatencyRuntime {
    runtime ??= new Function(`${LATENCY_HELPER_SOURCE}\nreturn { latencyAssert, latencyParse };`)() as LatencyRuntime;
    return runtime;
}

export const LATENCY_ADVICE =
    "Look at what the endpoint does per request: slow database queries, missing indexes, work that could be cached, or calls to other services. Compare with how long it takes when nothing else is running.";

/** The check's words for a call that answered with a server error: a failure, never slowness. */
export const SPEED_CHECK_SERVER_ERROR = /fails instead of answering/;
export const SPEED_CHECK_SERVER_ERROR_ADVICE = "Look in the server’s log for the error at the time of the run.";

export const LATENCY_BASIS = "API endpoint answers slowly";

export interface LatencyGenOptions {
    maxEndpoints: number;
    /** Budget overrides, e.g. "p95:500 max:2000 runs:15". */
    budgets?: string;
}

const budgetLabel = (budgets?: string) => {
    const m = /(?:^|[\s,;])p95[:=](\S+)/i.exec(budgets ?? "");
    const v = m ? budgetValue("p95", m[1]!) : NaN;
    const ms = Number.isFinite(v) ? v : LATENCY_DEFAULT_P95_MS;
    return ms >= 1000 ? `${+(ms / 1000).toFixed(1)} s` : `${ms} ms`;
};

/** A few safe GET endpoints that can be called with what the description or the traffic already provides. */
export function generateLatencySpecs(endpoints: ApiEndpointModel[], opts: LatencyGenOptions): DraftSpec[] {
    const out: DraftSpec[] = [];
    for (const ep of endpoints) {
        if (out.length >= opts.maxEndpoints) break;
        // Never a GET that acts (GET /user/logout, 21 times, would end the shared session) or an event stream (no answer ever ends).
        if (ep.method !== "GET" || streamingReason(ep) || UNSAFE_GET.test(ep.path)) continue;
        const path = ep.source === "openapi" ? fillPath(ep.path, ep) : (ep.examplePath ?? ep.path);
        if (!path || path.includes("{") || UNSAFE_GET.test(path)) continue;
        const steps: Step[] = [
            { action: "request", method: "GET", path, ...(queryFor(ep) ? { query: queryFor(ep) } : {}), auth: "default", description: `Send GET ${path}` },
            { action: "assertResponse", check: "latency", ...(opts.budgets ? { expected: opts.budgets } : {}), description: `Responses arrive quickly (95% within ${budgetLabel(opts.budgets)}), measured one request at a time` },
        ];
        out.push({
            title: `GET ${ep.path}: responds quickly`,
            description: `Calls the endpoint ${loadLatencyRuntime().latencyParse(opts.budgets).runs} times, one after another (one extra warm-up request is not counted), and compares the typical and the slowest response times with the budget. Not a load test.`,
            kind: "api",
            category: "Performance",
            type: "performance",
            priority: "medium",
            preconditions: ep.requiresAuth ? ["A valid API credential is configured (API_TOKEN)"] : [],
            steps,
            expectedResults: [`95% of responses arrive within ${budgetLabel(opts.budgets)}`],
            testData: {},
            tags: ["api", "performance"],
            source: { origin: "performance-check" },
        });
    }
    // A request without a required header (X-Tenant-Id) is refused, and a refusal is never measured: the check would measure nothing.
    return withRequiredHeaders(out, endpoints);
}

/** A failed run is a latency finding only when the failing step is the latency check and its error is the check's own message. */
export function latencyFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    return stepFinding(spec, run, (s) => s?.action === "assertResponse" && s.check === "latency", LATENCY_FAILURE_PREFIX, (message) => (SPEED_CHECK_SERVER_ERROR.test(message) ? SPEED_CHECK_SERVER_ERROR_ADVICE : LATENCY_ADVICE));
}

/** Worst severity of a latency finding reason (undefined if it is not one). */
export function parseLatencyReason(reason: string): "high" | "medium" | "low" | undefined {
    return reasonSeverity(reason, LATENCY_FAILURE_PREFIX);
}
