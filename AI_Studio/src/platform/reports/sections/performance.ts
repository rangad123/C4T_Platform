/**
 * Performance report sections: each page's measured timings against its budgets, the slowest page and where its time goes, the timed API
 * calls and the basic load check, and the limits of what was measured (the median of 3 fresh loads from where the runner ran; the load
 * check is at most 10 users on safe GET calls, not a capacity test). Findings: each page, call or load check over a budget.
 */
import type { EndpointResult, PageTiming, PerformanceOutcome } from "../../agent-outcomes/performance.js";
import type { Sample } from "../../quality/perf-store.js";
import { claim, type Claim, type ReportFinding, type ReportSection } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";
import type { AgentSectionBuilder } from "./index.js";
import { cited, counted, firstLine, ids, listed } from "./util.js";

const NAME: Record<string, string> = { lcp: "main content shown (LCP)", fcp: "first content shown (FCP)", ttfb: "server's first byte (TTFB)", load: "page fully loaded", cls: "layout shift (CLS)", tbt: "time blocked by scripts (TBT)", weight: "page weight", requests: "requests" };
const fmt = (s: Sample) => (s.unit === "ms" ? `${Math.round(s.value)} ms` : s.unit === "bytes" ? `${(s.value / 1024).toFixed(s.value < 10240 ? 1 : 0)} KB` : s.unit === "score" ? String(Math.round(s.value * 1000) / 1000) : `${s.value}${s.unit === "count" ? "" : ` ${s.unit}`}`);
const fmtBudget = (s: Sample) => (s.budget === undefined ? "" : fmt({ ...s, value: s.budget }));
const metric = (p: { metrics: Sample[] }, m: string) => p.metrics.find((x) => x.metric === m);
const where = (p: PageTiming) => `${p.path}${p.signedIn ? " (signed in)" : ""}`;
const metricRef = (ev: EvidenceIndex, x: { testId: string; jobId: string }, s: Sample, label: string) => ev.metric({ testId: x.testId, jobId: x.jobId, name: s.metric, value: `${label}: ${NAME[s.metric] ?? s.metric} ${fmt(s)}${s.budget !== undefined ? ` (budget ${fmtBudget(s)})` : ""}` });
const refsOf = (ev: EvidenceIndex, x: { testId: string; jobId: string; metrics: Sample[] }, label: string) => ids(x.metrics.map((s) => metricRef(ev, x, s, label)));
const over = (x: { metrics: Sample[] }) => x.metrics.filter((s) => s.budget !== undefined && s.value > s.budget);

function pages(o: PerformanceOutcome, ev: EvidenceIndex): ReportSection {
    const measured = o.pages.filter((p) => p.metrics.length);
    const slow = measured[0];
    const claims: Claim[] = [
        ...cited("fact", `${counted(measured.length, "page")} measured: ${measured.filter((p) => p.verdict === "within").length} within every budget, ${measured.filter((p) => p.verdict === "over").length} over at least one.`, [...new Set(measured.flatMap((p) => refsOf(ev, p, where(p))))]),
    ];
    if (slow) {
        const lcp = metric(slow, "lcp") ?? metric(slow, "load");
        const ttfb = metric(slow, "ttfb");
        if (lcp) claims.push(...cited("fact", `The slowest page is ${where(slow)}: ${NAME[lcp.metric]} after ${fmt(lcp)}${lcp.budget !== undefined ? ` against a budget of ${fmtBudget(lcp)}` : ""}.`, ids(metricRef(ev, slow, lcp, where(slow)))));
        // Where the time goes: the server's answer before anything can show, or the page's own work after it.
        if (lcp && ttfb && lcp.value > 0)
            claims.push(
                claim(
                    "hypothesis",
                    ttfb.value / lcp.value >= 0.5
                        ? `On ${where(slow)} most of the wait (${fmt(ttfb)} of ${fmt(lcp)}) is before the server's first byte: the server's answer, not the page's size, is the place to look first.`
                        : `On ${where(slow)} the server answers in ${fmt(ttfb)}; most of the ${fmt(lcp)} is the browser loading and drawing the page (its size, requests and scripts).`,
                    ids(metricRef(ev, slow, ttfb, where(slow)), metricRef(ev, slow, lcp, where(slow))),
                    "rules",
                    "first byte compared with main content time",
                ),
            );
    }
    const cols = ["lcp", "fcp", "ttfb", "cls", "tbt", "weight", "requests"];
    return {
        id: "perf-pages",
        kind: "results",
        title: "Page timings, slowest first",
        claims,
        table: {
            columns: [{ key: "page", label: "Page" }, ...cols.map((m) => ({ key: m, label: m === "weight" ? "Weight" : m === "requests" ? "Requests" : m.toUpperCase(), align: "right" as const })), { key: "verdict", label: "Budgets" }],
            rows: o.pages.map((p) => ({
                cells: { page: where(p), ...Object.fromEntries(cols.map((m) => [m, metric(p, m) ? fmt(metric(p, m)!) : null])), verdict: p.verdict === "within" ? "Within" : p.verdict === "over" ? `Over: ${over(p).map((s) => s.metric.toUpperCase()).join(", ") || "see detail"}` : "Not measured" },
                evidence: refsOf(ev, p, where(p)),
                tone: p.verdict === "over" ? ("bad" as const) : p.verdict === "not-measured" ? ("mute" as const) : ("ok" as const),
            })),
            note: "Each timing is the median of 3 fresh loads (no cache) in the newest run that measured the page.",
        },
    };
}

function endpoints(id: string, title: string, rows: EndpointResult[], ev: EvidenceIndex, load: boolean): ReportSection | null {
    if (!rows.length) return null;
    const bad = rows.filter((r) => r.verdict === "over");
    const within = rows.filter((r) => r.verdict === "within").length;
    // A call that was not measured is neither within nor over its budget: said apart.
    const unmeasured = rows.length - bad.length - within;
    const noun = load ? "endpoint" : "call";
    const limit = load ? "the load check's limits" : "their time budget";
    const text = bad.length
        ? `${counted(bad.length, noun)} of ${rows.length} ${load ? "did not hold up under the load check" : bad.length === 1 ? "was over its time budget" : "were over their time budget"}: ${listed(bad.map((r) => r.endpoint))}${unmeasured ? `; ${unmeasured} not measured` : ""}.`
        : !unmeasured
          ? `All ${counted(rows.length, noun)} stayed within ${limit}.`
          : `${counted(within, noun)} of ${rows.length} stayed within ${load ? limit : within === 1 ? "its time budget" : limit}; ${unmeasured} not measured.`;
    return {
        id,
        kind: "results",
        title,
        claims: cited("fact", text, [...new Set(rows.flatMap((r) => refsOf(ev, r, r.endpoint)))]),
        table: {
            columns: [{ key: "endpoint", label: "Endpoint" }, { key: "measured", label: "Measured" }, { key: "verdict", label: "Result" }],
            rows: rows.map((r) => ({ cells: { endpoint: r.endpoint, measured: r.metrics.map((s) => `${s.metric} ${fmt(s)}${s.budget !== undefined ? ` / ${fmtBudget(s)}` : ""}`).join(", ") || null, verdict: r.verdict === "within" ? "Within" : r.verdict === "over" ? firstLine(r.note, 160) || "Over" : "Not measured" }, evidence: refsOf(ev, r, r.endpoint), tone: r.verdict === "over" ? ("bad" as const) : undefined })),
        },
    };
}

function overFinding(x: { testId: string; jobId: string; metrics: Sample[]; note: string | null }, label: string, kind: "page" | "call" | "load", ev: EvidenceIndex): ReportFinding {
    const refs = refsOf(ev, x, label);
    const lines = over(x);
    return {
        id: `perf:${x.testId}`,
        title: kind === "page" ? `${label} is over its speed budget` : kind === "load" ? `${label} slows down or fails under the load check` : `${label} answers slower than its budget`,
        severity: null,
        severityBasis: null,
        impact: cited("observation", kind === "page" ? `${lines.length && lines.every((s) => s.metric === "cls") ? "The content moves while it loads, more than the budget allows," : "Visitors wait longer than the budget"} on ${label}${lines.length ? `: ${lines.map((s) => `${NAME[s.metric] ?? s.metric} ${fmt(s)} against ${fmtBudget(s)}`).join("; ")}` : ""}.` : `${label}: ${firstLine(x.note, 300)}`, refs)[0] ?? null,
        confidence: null,
        confidenceBasis: kind === "page" ? "Median of 3 fresh loads in one run; timings depend on the test environment" : "One measured run; timings depend on the test environment",
        verified: false,
        stateLabel: null,
        affected: [kind === "page" ? label.replace(/ \(signed in\)$/, "") : label],
        claims: lines.length ? lines.flatMap((s) => cited("fact", `${NAME[s.metric] ?? s.metric}: ${fmt(s)}, budget ${fmtBudget(s)}.`, ids(metricRef(ev, x, s, label)))) : x.note ? cited("observation", firstLine(x.note, 400), refs) : [],
        recommendation: claim("recommendation", `Run the agent again on a steady environment to confirm, then look at ${lines.some((s) => s.metric === "ttfb") || kind !== "page" ? "the server's handling of this request" : "what the page loads (its weight, requests and scripts)"}.`, refs),
        reproduction: null,
        steps: kind === "page" ? [`Open ${label} in a fresh browser (no cache) and record the timings.`] : [`Call ${label} and time the answer.`],
        evidence: refs,
        testId: x.testId,
    };
}

export const performanceSections: AgentSectionBuilder<PerformanceOutcome> = {
    objective: (o) => `Time each key page in a browser against speed budgets${o.calls.length ? ", time a few safe API calls" : ""}${o.load.length ? " and run a basic load check of up to 10 users on safe GET calls" : ""}.`,
    sections: (o, ev) => [pages(o, ev), endpoints("perf-calls", "API call timings", o.calls, ev, false), endpoints("perf-load", "Basic load check", o.load, ev, true)].filter((s): s is ReportSection => s !== null),
    findings: (o, ev) => [
        ...o.pages.filter((p) => p.verdict === "over").map((p) => overFinding(p, where(p), "page", ev)),
        ...o.calls.filter((c) => c.verdict === "over").map((c) => overFinding(c, c.endpoint, "call", ev)),
        ...o.load.filter((c) => c.verdict === "over").map((c) => overFinding(c, c.endpoint, "load", ev)),
    ],
    limitations: (o, ev) => {
        const out: Claim[] = [];
        for (const p of o.pages.filter((x) => x.verdict === "not-measured")) out.push(...cited("fact", `${where(p)} was not measured: ${firstLine(p.note, 160) || "no measurement recorded"}.`, ids(ev.test({ testId: p.testId, jobId: p.jobId, label: p.title }))));
        for (const c of [...o.calls, ...o.load].filter((x) => x.verdict === "not-measured")) out.push(...cited("fact", `${c.endpoint} was not measured: ${firstLine(c.note, 160) || "no measurement recorded"}.`, ids(ev.test({ testId: c.testId, jobId: c.jobId, label: c.endpoint }))));
        if (o.pages.length) out.push(claim("recommendation", "Timings are measured in a test browser from where the runner ran, on the test environment, not from real visitors: a desktop-sized window with no network or processor slowdown (unless the budgets say slow-4g), and layout shifts counted only while the page loads. Responsiveness to taps and typing (INP) needs real visitors, so Total Blocking Time (TBT) stands in for it. Compare the timings with your production monitoring before acting on small differences.", [], "rules"));
        if (o.pages.length && !o.load.length) out.push(claim("recommendation", "No load check ran in these runs; turn on load checks for a run (never against production) to see how safe calls hold up with up to 10 users at once.", [], "rules"));
        if (o.load.length) out.push(claim("recommendation", "The load check is small by design (at most 10 users, 300 requests per call); it is not a stress or capacity test.", [], "rules"));
        return out;
    },
    metrics: (o) => {
        const lcps = o.pages.flatMap((p) => (metric(p, "lcp") ? [metric(p, "lcp")!.value] : []));
        return {
            pages: o.pages.length,
            pagesOver: o.pages.filter((p) => p.verdict === "over").length,
            pagesNotMeasured: o.pages.filter((p) => p.verdict === "not-measured").length,
            calls: o.calls.length,
            callsOver: o.calls.filter((c) => c.verdict === "over").length,
            loadChecks: o.load.length,
            loadOver: o.load.filter((c) => c.verdict === "over").length,
            ...(lcps.length ? { slowestLcpMs: Math.max(...lcps) } : {}),
        };
    },
    verdict: (o) => {
        if (!o.runs) return "not-run";
        const all = [...o.pages, ...o.calls, ...o.load];
        return all.some((x) => x.verdict === "over") ? "problems-found" : !all.length || all.some((x) => x.verdict === "not-measured") ? "incomplete" : "no-problems-found";
    },
};
