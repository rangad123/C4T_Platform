/**
 * What the Performance agent's timings mean to a person: one problem per kind with the pages or calls it is on (worst first), and what
 * was not timed by cause, each with what to do. Pure: read from the outcome's rows (performance.ts), no I/O.
 */
import { LATENCY_ADVICE, SPEED_CHECK_SERVER_ERROR, SPEED_CHECK_SERVER_ERROR_ADVICE } from "../../engine/performance/latency.js";
import { LOAD_ADVICE } from "../../engine/performance/load.js";
import { PERF_GOOD, PERF_POOR, PERFORMANCE_ADVICE } from "../../engine/performance/checks.js";
import type { Sample } from "../quality/perf-store.js";
import type { EndpointResult, PageTiming, PerformanceOutcome } from "./performance.js";

type PageKind = keyof typeof PERFORMANCE_ADVICE;
export type ProblemKind = PageKind | "page" | "call" | "call-error" | "load";
export type SpeedSeverity = "high" | "medium" | "low";

export interface SpeedProblem {
    kind: ProblemKind;
    /** The problem in plain words; `places` says where. */
    title: string;
    /** What it means to a visitor. */
    what: string;
    fix: string;
    /** The worst of its places. */
    severity: SpeedSeverity;
    /** Worst first. `sample`: the value over its target; without one (a load check, a call that failed) `note` is the check's own text. */
    places: Array<{ testId: string; jobId: string; name: string; sample: Sample | null; note: string | null }>;
}

/** What was not timed for one reason, and what to do about it; `fix` is null when it was left out on purpose. */
export interface SpeedGap {
    cause: "sign-in" | "behind-sign-in" | "left-out" | "call-sign-in" | "rate-limit" | "stopped" | "expired" | "other";
    /** Ends the sentence "3 pages were not timed: …". */
    why: string;
    fix: string | null;
    items: Array<{ testId: string; kind: "page" | "call" | "load"; name: string; reason: string }>;
}

/** "/cart", "/cart (signed in)", "/cart (signed in as admin)". */
export const pageName = (p: Pick<PageTiming, "path" | "signedIn" | "account">) => `${p.path}${p.signedIn ? ` (signed in${p.account ? ` as ${p.account}` : ""})` : ""}`;

/** The engine's advice without its "Layout shifts:" label. */
const advice = (k: PageKind) => {
    const text = PERFORMANCE_ADVICE[k].replace(/^[^:]+: /, "");
    return text.charAt(0).toUpperCase() + text.slice(1);
};
const WORDS: Record<ProblemKind, { title: string; what: string; fix: string }> = {
    cls: { title: "Content jumps while the page loads", what: "Text and buttons move while the page fills in, so visitors lose their place or tap the wrong thing.", fix: advice("cls") },
    lcp: { title: "The main content appears late", what: "Visitors wait in front of an unfinished page before they see what they came for.", fix: advice("lcp") },
    fcp: { title: "The screen stays blank for too long", what: "After opening the page visitors see nothing at first, and may think it is broken.", fix: advice("fcp") },
    ttfb: { title: "The server is slow to start answering", what: "Nothing can show until the server answers, so every visitor waits.", fix: advice("ttfb") },
    tbt: { title: "The page does not react to taps at first", what: "It looks ready, but taps and typing do nothing until its scripts have finished.", fix: advice("tbt") },
    weight: { title: "The page downloads a lot of data", what: "It opens slowly on a phone connection and uses up the visitor’s data.", fix: advice("weight") },
    requests: { title: "The page loads too many files", what: "Each file is a request of its own, so the page opens slowly on a poor connection.", fix: advice("requests") },
    page: { title: "The page loads slowly", what: "Visitors wait longer than the target for this page.", fix: "Run the agent again to see which part of the load is slow." },
    call: { title: "API calls answer slowly", what: "Every screen that uses them keeps people waiting.", fix: LATENCY_ADVICE },
    "call-error": { title: "API calls fail when they are repeated", what: "Called several times in a row, they answered with a server error, so people may get an error instead of their data.", fix: SPEED_CHECK_SERVER_ERROR_ADVICE },
    load: { title: "API calls struggle when several people use them at once", what: "At a busy moment people wait longer or get errors.", fix: LOAD_ADVICE },
};

const RANK: Record<SpeedSeverity, number> = { high: 0, medium: 1, low: 2 };
/** As the checks rate their own lines (engine/performance/checks.ts and latency.ts `sev`, load.ts loadProblems). */
function severityOf(kind: ProblemKind, s: Sample): SpeedSeverity {
    const budget = s.budget!;
    if (kind === "call") return s.value >= budget * 3 ? "high" : s.value >= budget * 1.5 ? "medium" : "low";
    if (kind === "load") return s.metric === "load_error_rate" && s.value <= 5 ? "low" : "medium";
    if (!Object.hasOwn(PERF_POOR, kind)) return "low";
    const k = kind as keyof typeof PERF_POOR;
    const poor = budget === PERF_GOOD[k] ? PERF_POOR[k] : budget * 1.6;
    return s.value >= poor * 2 ? "high" : s.value >= poor ? "medium" : "low";
}
const over = (x: { metrics: Sample[] }) => x.metrics.filter((s) => s.budget !== undefined && s.value > s.budget);
const ratio = (s: Sample | null) => (s?.budget ? s.value / s.budget : 0);

export function problemsOf(o: PerformanceOutcome): SpeedProblem[] {
    const by = new Map<ProblemKind, SpeedProblem>();
    const add = (kind: ProblemKind, x: PageTiming | EndpointResult, name: string, sample: Sample | null, severity: SpeedSeverity) => {
        const p = by.get(kind) ?? { kind, ...WORDS[kind], severity, places: [] };
        if (RANK[severity] < RANK[p.severity]) p.severity = severity;
        p.places.push({ testId: x.testId, jobId: x.jobId, name, sample, note: x.note });
        by.set(kind, p);
    };
    for (const p of o.pages.filter((x) => x.verdict === "over")) {
        const lines = over(p).filter((s) => Object.hasOwn(PERFORMANCE_ADVICE, s.metric));
        for (const s of lines) add(s.metric as PageKind, p, pageName(p), s, severityOf(s.metric as PageKind, s));
        if (!lines.length) add("page", p, pageName(p), null, "medium");
    }
    for (const c of o.calls.filter((x) => x.verdict === "over")) {
        if (SPEED_CHECK_SERVER_ERROR.test(c.note ?? "")) {
            add("call-error", c, c.endpoint, null, "high");
            continue;
        }
        const worst = over(c).sort((a, b) => ratio(b) - ratio(a))[0];
        add("call", c, c.endpoint, worst ?? null, worst ? severityOf("call", worst) : "medium");
    }
    for (const c of o.load.filter((x) => x.verdict === "over")) {
        const levels = over(c).map((s) => severityOf("load", s));
        add("load", c, c.endpoint, null, levels.length && levels.every((l) => l === "low") ? "low" : "medium");
    }
    for (const p of by.values()) p.places.sort((a, b) => ratio(b.sample) - ratio(a.sample));
    return [...by.values()].sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.places.length - a.places.length);
}

export const RUN_STOPPED = "The run ended before this was timed.";

/** Why a row has no timing, read from the check's own sentence (latency.ts and load.ts notes, identity/signed-in.ts, a11y/specs.ts). */
function causeOf(reason: string): SpeedGap["cause"] {
    if (/^Could not (?:sign in|start signed in)|signed-in session was not accepted/.test(reason)) return "sign-in";
    if (/^Not checked: needs a sign-in/.test(reason)) return /was not among the pages/.test(reason) ? "left-out" : "behind-sign-in";
    if (/HTTP 429/.test(reason)) return "rate-limit";
    if (/answered HTTP 40[13]\b/.test(reason)) return "call-sign-in";
    if (reason === RUN_STOPPED) return "stopped";
    return /Details expired\.$|no longer kept/.test(reason) ? "expired" : "other";
}
const GAP: Record<SpeedGap["cause"], { why: string; fix: string | null }> = {
    "sign-in": { why: "the agent could not sign in", fix: "Check the username and password in Settings → Sign-in, then run the agent again." },
    "behind-sign-in": { why: "opening needs a sign-in", fix: "Add sign-in details in Settings → Sign-in, then run the agent again." },
    "left-out": { why: "the agent times only a few signed-in pages", fix: null },
    "call-sign-in": { why: "the application asked for a sign-in", fix: "Add or check the bearer token under API access in Settings → Sign-in, then run the agent again." },
    "rate-limit": { why: "the application limits how often it can be called", fix: "Raise that limit on your test environment, then run the agent again." },
    stopped: { why: "the run ended first", fix: "Run the agent again." },
    expired: { why: "the reason is no longer kept", fix: "Run the agent again." },
    other: { why: "the check did not get that far", fix: "See the reasons under Not measured, then run the agent again." },
};

export function gapsOf(o: PerformanceOutcome): SpeedGap[] {
    const by = new Map<SpeedGap["cause"], SpeedGap>();
    const add = (kind: "page" | "call" | "load", x: PageTiming | EndpointResult, name: string) => {
        const reason = x.note ?? "No reason was recorded.";
        const cause = causeOf(reason);
        const g = by.get(cause) ?? { cause, ...GAP[cause], items: [] };
        g.items.push({ testId: x.testId, kind, name, reason });
        by.set(cause, g);
    };
    const none = (x: { verdict: string }) => x.verdict === "not-measured";
    for (const p of o.pages.filter(none)) add("page", p, pageName(p));
    for (const c of o.calls.filter(none)) add("call", c, c.endpoint);
    for (const c of o.load.filter(none)) add("load", c, c.endpoint);
    return [...by.values()].sort((a, b) => b.items.length - a.items.length);
}
