/**
 * Knowledge & Caching Phase 3 (PHASE_3_DESIGN.md §2, §4): the payload types of the reuse events and the one place every reuse metric is
 * defined. Pure: rows in, figures out; no database, no clock of its own. The job route (knowledge/routes.ts), the agent runs list
 * (testing-agents/workspace-routes.ts), the project route (knowledge/project-routes.ts) and the repeat bench all read through it.
 *
 * Two kinds of AI saving are kept apart everywhere and never added together:
 *  - app-level calls avoided: answers served from llm_response_cache, no model call (ai_usage.cached_calls, saved_*_tokens);
 *  - provider prompt cache: input tokens the provider read from or wrote to its own cache (ai_usage.cache_read/write_tokens); those calls
 *    were made and billed, reads at a lower rate.
 * A figure with no data is null ("not counted"), never 0. Money is only ever an estimate, labelled with its method; a model with no price
 * is counted as unpriced, never as $0; rows billed to a personal key are left out of money estimates (their model is hidden from others).
 */

/** Event kinds (stage discovery unless said otherwise). */
export const KNOWLEDGE_RECORDED = "knowledge_recorded";
export const KNOWLEDGE_STALE = "knowledge_stale";

/** N1 `knowledge_recorded` (repo-sink.ts saveModel): the job's running tally; readers use the last event. */
export interface KnowledgeRecordedData {
    added: number;
    validated: number;
    changed: number;
    gone: number;
    signedIn: boolean;
}

import { STALE_KINDS, type StaleKind } from "../../engine/memory/knowledge.js";
export { STALE_KINDS, type StaleKind };

/** N2 `knowledge_stale` (job-runner.ts, from KnowledgeStore.staleOf): emitted only when there are stale rows. */
export interface KnowledgeStaleData {
    pages: number;
    reasons: Record<StaleKind, number>;
    /** At most 20 paths, by name. */
    paths: string[];
}

/** The stale reason the refresh route writes: a date, no person (rows have no person column). */
export const refreshReason = (at: Date): string => `refresh asked on ${at.toISOString().slice(0, 10)}`;

export const noStale = (): Record<StaleKind, number> => ({ refresh: 0, notSeen: 0, detector: 0, gone: 0, refused: 0 });

// ── per run ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One recorded event as the metrics read it (agent_events: kind, stage, data_json parsed, created_at). */
export interface ReuseEvent {
    kind: string;
    stage?: string;
    data: unknown;
    createdAt: string;
}

/** What one run reused and recorded; null = not counted (the run, or its runner, did not record it). */
export interface RunReuse {
    /** Distinct pages the crawl visited (page_visited data.url). */
    pagesVisited: number | null;
    /** Pages whose probe results were reused (the last probes_reused data.pages). */
    pagesReused: number | null;
    /** Route reuse rate: known pages the crawl started from ÷ distinct pages visited. */
    routeReuse: number | null;
    /** Element and interaction reuse rate: pages whose probes were reused ÷ distinct pages visited. */
    interactionReuse: number | null;
    /** Pages new to the shared knowledge (the last knowledge_recorded data.added). */
    newPages: number | null;
    /** Probe actions the reused results record (an estimate: probes_reused data.actionsSkipped). */
    actionsSkipped: number | null;
    /** First to last discovery-stage event. */
    discoveryMs: number | null;
    /** AI questions that may reuse a kept answer, and those that found none (response_cache_summary). */
    lookups: number | null;
    misses: number | null;
    /** Times the run waited for another run exploring the site (discovery_wait). */
    waited: number | null;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const ratio = (a: number | null, b: number | null): number | null => (a === null || b === null || b <= 0 ? null : Math.min(1, a / b));

export function runReuseOf(events: readonly ReuseEvent[]): RunReuse {
    const of = (kind: string) => events.filter((e) => e.kind === kind);
    const last = (kind: string) => of(kind).at(-1);
    const urls = new Set(of("page_visited").map((e) => String(rec(e.data).url ?? "")).filter(Boolean));
    const pagesVisited = urls.size ? urls.size : null;
    const pr = last("probes_reused");
    const pagesReused = pr ? count(rec(pr.data).pages) : null;
    const fromMemory = last("pages_from_memory");
    const recorded = last(KNOWLEDGE_RECORDED);
    const times = events.filter((e) => e.stage === "discovery").map((e) => Date.parse(e.createdAt)).filter(Number.isFinite);
    const summaries = of("response_cache_summary").map((e) => rec(e.data));
    const sum = (key: string) => (summaries.length ? summaries.reduce((n, d) => n + (count(d[key]) ?? 0), 0) : null);
    const waits = of("discovery_wait").length;
    return {
        pagesVisited,
        pagesReused,
        routeReuse: ratio(fromMemory ? count(rec(fromMemory.data).pages) : null, pagesVisited),
        interactionReuse: ratio(pagesReused, pagesVisited),
        newPages: recorded ? count(rec(recorded.data).added) : null,
        actionsSkipped: pr ? count(rec(pr.data).actionsSkipped) : null,
        discoveryMs: times.length >= 2 ? Math.max(...times) - Math.min(...times) : null,
        lookups: sum("lookups"),
        misses: sum("misses"),
        waited: waits ? waits : null,
    };
}

/** Artifact reuse rate (Test Case Generation only): requirements whose cases were reused ÷ (reused + generated). */
export function caseReuseOf(events: readonly ReuseEvent[]): { reused: number; generated: number; rate: number | null } | null {
    const e = events.filter((x) => x.kind === "cases_reused").at(-1);
    if (!e) return null;
    const reused = count(rec(e.data).reused) ?? 0;
    const generated = count(rec(e.data).generated) ?? 0;
    return { reused, generated, rate: ratio(reused, reused + generated) };
}

/** Pages a refresh, expiry or the detector made the run look at again (the last knowledge_stale), or null. */
export function staleOfRun(events: readonly ReuseEvent[]): KnowledgeStaleData | null {
    const e = events.filter((x) => x.kind === KNOWLEDGE_STALE).at(-1);
    if (!e) return null;
    const d = rec(e.data);
    const reasons = noStale();
    for (const k of STALE_KINDS) reasons[k] = count(rec(d.reasons)[k]) ?? 0;
    return { pages: count(d.pages) ?? 0, reasons, paths: Array.isArray(d.paths) ? d.paths.filter((p): p is string => typeof p === "string").slice(0, 20) : [] };
}

/** Paths of the pages whose structure changed (N3), or [] when not recorded. */
export function changedPathsOf(events: readonly ReuseEvent[]): string[] {
    const pr = events.filter((x) => x.kind === "probes_reused").at(-1);
    const paths = pr ? rec(pr.data).changedPaths : undefined;
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string").slice(0, 20) : [];
}

/** The fixed "fresh checks" sentence per agent (PHASE_3_DESIGN §4.2); Test Case Generation's names its count. */
export function freshChecksOf(agentId: string | undefined, casesGenerated?: number): string | null {
    switch (agentId) {
        case "accessibility":
            return "Every accessibility check ran fresh on this run.";
        case "ux":
            return "Health checks and the screen review ran fresh.";
        case "responsive-ui":
            return "Every screen size was checked fresh.";
        case "localization":
            return "Every language was checked fresh.";
        case "security":
            return "Access checks, headers and cookies were checked fresh for each sign-in.";
        case "api":
            return "The OpenAPI document was fetched again and every API test ran fresh.";
        case "performance":
            return "Every timing was measured fresh.";
        case "test-generation":
            return casesGenerated === undefined ? null : `Test cases were written for ${casesGenerated} new or changed requirement${casesGenerated === 1 ? "" : "s"}.`;
        default:
            return null;
    }
}

/** The event kinds reuseLineOf reads. */
export const REUSE_LINE_KINDS = ["page_visited", "probes_reused", KNOWLEDGE_RECORDED, KNOWLEDGE_STALE, "cases_reused", "discovery_wait", "exploration_resumed", "understanding_resumed", "understanding_reused"];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One line of what a run reused, for its row in the agent's Runs list: "Reused 9 of 12 pages · 3 new pages · 1 looked at again because it
 * changed", or "Reused cases of 5 of 7 requirements". No AI or cost figures. Null when nothing was reused or recorded.
 */
export function reuseLineOf(events: readonly ReuseEvent[]): string | null {
    const cases = caseReuseOf(events);
    if (cases) return cases.reused > 0 ? `Reused cases of ${cases.reused} of ${cases.reused + cases.generated} requirements` : null;
    const r = runReuseOf(events);
    const parts: string[] = [];
    // A Retry or Continue that carried on from the earlier run's pages (MM-LIVE B9: its Runs row said nothing).
    const resumed = count(rec(events.find((e) => e.kind === "exploration_resumed")?.data).pages);
    if (resumed) parts.push(`Carried on from the earlier run: its ${plural(resumed, "page")} not explored again${events.some((e) => e.kind === "understanding_resumed") ? ", nor read by the AI again" : ""}`);
    // Unchanged pages not sent to the AI again: the real AI saving of a repeat run, which the answer cache then cannot count (AI-3).
    const understood = rec(events.findLast((e) => e.kind === "understanding_reused")?.data);
    if (!resumed && count(understood.pages)) parts.push(`${count(understood.pages)} of ${plural(count(understood.of) ?? 0, "page")} not read by the AI again`);
    if (r.pagesReused && r.pagesVisited) parts.push(`Reused ${r.pagesReused} of ${plural(r.pagesVisited, "page")}`);
    else if (r.pagesReused) parts.push(`Reused ${plural(r.pagesReused, "page")}`);
    if (r.newPages) parts.push(plural(r.newPages, "new page"));
    const changed = changedPathsOf(events).length || count(rec(events.filter((e) => e.kind === "probes_reused").at(-1)?.data).changed) || 0;
    if (changed) parts.push(`${changed} looked at again because ${changed === 1 ? "it" : "they"} changed`);
    const asked = staleOfRun(events)?.reasons.refresh ?? 0;
    if (asked) parts.push(`${asked} looked at again as asked`);
    if (r.waited) parts.push("waited for another run, then reused its pages");
    return parts.length ? parts.join(" · ") : null;
}

// ── AI usage: app-level calls avoided and provider prompt cache, never summed ────────────────────────────────────────────────────────

/** ai_usage summed per model and billing owner. */
export interface UsageTotals {
    model: string;
    billingOwner: string;
    calls: number;
    cachedCalls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    savedInputTokens: number;
    savedOutputTokens: number;
}

/** A price per million tokens (ai_prices); the cache prices are optional. */
export interface MTokPrice {
    inputPerMTok: number;
    outputPerMTok: number;
    cachedInputPerMTok?: number;
    cacheWritePerMTok?: number;
}

export const ESTIMATE_METHODS = {
    appLevel:
        "Estimated: for each model, the tokens the kept answers took when they were first asked, at that model's input and output price, with no cache discount. Models without a price are not counted; work on a personal key is left out.",
    provider:
        "Estimated: for each model, tokens read from the provider's cache × (input price − cached input price), minus tokens written to it × (cache write price − input price). Models without cache prices are not counted; work on a personal key is left out.",
} as const;

export interface CacheSavings {
    window: "30 days";
    appLevel: { callsAvoided: number; callsMade: number; lookups: number | null; misses: number | null; savedInputTokens: number; savedOutputTokens: number };
    provider: { cacheReadTokens: number; cacheWriteTokens: number; inputTokens: number; readPercent: number | null };
    /** Null when no usage row exists. Each USD figure is null when no priced model had any of that saving. */
    estimate: { appLevelUsd: number | null; providerUsd: number | null; unpricedModels: number; personalKeyRowsLeftOut: boolean; method: typeof ESTIMATE_METHODS } | null;
}

const PERSONAL = "personal";
const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

/**
 * The project's (or a run's) AI savings, in two kinds kept apart: calls the response cache answered (no model call) and tokens the
 * provider's own cache read and wrote (calls still made, still billed). The counts include every row (no model is named in them); money
 * estimates leave out rows a personal key paid for and never price an unpriced model at $0.
 */
export function cacheSavingsOf(rows: readonly UsageTotals[], prices: ReadonlyMap<string, MTokPrice>, cacheEvents: { lookups: number | null; misses: number | null }): CacheSavings {
    let callsAvoided = 0;
    let callsMade = 0;
    let savedIn = 0;
    let savedOut = 0;
    let read = 0;
    let write = 0;
    let input = 0;
    for (const r of rows) {
        callsAvoided += r.cachedCalls;
        callsMade += r.calls;
        savedIn += r.savedInputTokens;
        savedOut += r.savedOutputTokens;
        read += r.cacheReadTokens;
        write += r.cacheWriteTokens;
        input += r.inputTokens;
    }
    let appUsd: number | null = null;
    let providerUsd: number | null = null;
    const unpriced = new Set<string>();
    let personalLeftOut = false;
    for (const r of rows) {
        const hasApp = r.savedInputTokens > 0 || r.savedOutputTokens > 0;
        const hasProvider = r.cacheReadTokens > 0 || r.cacheWriteTokens > 0;
        if (!hasApp && !hasProvider) continue;
        if (r.billingOwner === PERSONAL) {
            personalLeftOut = true;
            continue;
        }
        const price = prices.get(r.model);
        if (hasApp) {
            if (!price) unpriced.add(r.model);
            else appUsd = (appUsd ?? 0) + (r.savedInputTokens / 1e6) * price.inputPerMTok + (r.savedOutputTokens / 1e6) * price.outputPerMTok;
        }
        if (hasProvider) {
            const readOk = r.cacheReadTokens === 0 || price?.cachedInputPerMTok !== undefined;
            const writeOk = r.cacheWriteTokens === 0 || price?.cacheWritePerMTok !== undefined;
            if (!price || !readOk || !writeOk) unpriced.add(r.model);
            else
                providerUsd =
                    (providerUsd ?? 0) +
                    (r.cacheReadTokens / 1e6) * (price.inputPerMTok - (price.cachedInputPerMTok ?? price.inputPerMTok)) -
                    (r.cacheWriteTokens / 1e6) * ((price.cacheWritePerMTok ?? price.inputPerMTok) - price.inputPerMTok);
        }
    }
    return {
        window: "30 days",
        appLevel: { callsAvoided, callsMade, lookups: cacheEvents.lookups, misses: cacheEvents.misses, savedInputTokens: savedIn, savedOutputTokens: savedOut },
        // Cached reads are part of the input tokens (engine/llm/usage.ts).
        provider: { cacheReadTokens: read, cacheWriteTokens: write, inputTokens: input, readPercent: input > 0 ? Math.round((Math.min(read, input) / input) * 100) : null },
        estimate: rows.length
            ? { appLevelUsd: appUsd === null ? null : round4(appUsd), providerUsd: providerUsd === null ? null : round4(providerUsd), unpricedModels: unpriced.size, personalKeyRowsLeftOut: personalLeftOut, method: ESTIMATE_METHODS }
            : null,
    };
}

// ── project status ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type KnowledgeStatus = "empty" | "fresh" | "needs-look";

/** Nothing known yet / up to date / some pages will be looked at again (PHASE_3_DESIGN §4.1). */
export const knowledgeStatusOf = (s: { pages: number; stale: number }): KnowledgeStatus => (s.pages === 0 ? "empty" : s.stale > 0 ? "needs-look" : "fresh");
