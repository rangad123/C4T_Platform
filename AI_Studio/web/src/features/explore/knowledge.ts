/**
 * "What the explorer knows" (GET /api/projects/:id/jobs/:jobId/knowledge, src/platform/knowledge/routes.ts) and the Workspace's
 * "Knowledge and reuse" (GET /api/projects/:id/knowledge, knowledge/project-routes.ts): the answers' shapes and every sentence they are
 * explained with (PHASE_3_DESIGN.md §4). Pure (no React, no network), so each sentence is unit-tested against the fact it needs.
 */
// lib/format's plural, inline: this module is also read by the server's tests (no extension-less imports there).
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface KnowledgePage {
    path: string;
    title: string;
    type: string;
    depth: number;
    /** The date (ISO) of the exploration whose probe results this page took; absent: tried this run. */
    reusedFrom?: string;
    /** The id of its covered thumbnail (GET /api/artifacts/:id), while the file is kept. */
    thumbnail?: string;
    tests: Array<{ id: string; testKey: string; title: string }>;
}

export type StaleKind = "refresh" | "notSeen" | "detector" | "gone" | "refused";

/** What this run recorded about its own reuse (Phase 3); a field older runs lack is null ("not counted"). */
export interface KnowledgeRun {
    running: boolean;
    agentId: string | null;
    discoveryMs: number | null;
    newPages: number | null;
    changedPaths: string[];
    stale: { pages: number; reasons: Record<StaleKind, number>; paths: string[] } | null;
    waited: boolean;
    casesReused: { reused: number; generated: number } | null;
    actionsSkipped: number | null;
    /** What this agent always does fresh, as the platform says it (reuse-metrics.ts freshChecksOf, §4.2). */
    freshChecks: string | null;
}

export interface Knowledge {
    siteMap: { pages: KnowledgePage[]; from: "model" | "events" };
    reused: {
        pages: Array<{ path: string; since: string | null }>;
        total: number;
        spotChecked: number;
        expired: number;
        changed: number;
        reprobed: number;
        signIn: { path: string | null; since: string | null } | null;
        pagesFromMemory: { pages: number; gone: number } | null;
        understanding: { pages: number; of: number } | null;
        requirements: { total: number; inAreas: number; catchAll: number; notShown: number } | null;
        memory: string | null;
    };
    reuseOff: Array<{ reason: string; message: string }>;
    thumbnails: { keep: boolean; count: number };
    run?: KnowledgeRun;
    /** Left out by the platform for people who may not see AI usage and cost. */
    cacheSavings?: {
        aiCalls: number;
        inputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        cacheReadPercent: number;
        aiCallsSaved: number;
        savedInputTokens?: number;
        savedOutputTokens?: number;
        /** Response-cache lookups and misses; null when the run did not count them (older runs, runners before N4). */
        lookups?: number | null;
        misses?: number | null;
    };
}

/** "reused 2026-11-10" for a page that took earlier results. */
export const reusedWord = (iso: string | null | undefined): string => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? `Reused ${iso.slice(0, 10)}` : "Reused");

/** "/a", "/a and /b", "/a, /b, /c, /d, /e and 3 more". */
export const pathList = (paths: string[], max = 5): string => {
    const named = paths.slice(0, max);
    const more = paths.length - named.length;
    if (more > 0) return `${named.join(", ")} and ${more} more`;
    return named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : (named[0] ?? "");
};

const STALE_BECAUSE: Record<StaleKind, string> = {
    refresh: "someone asked for a refresh",
    notSeen: "they were not seen for 30 days",
    detector: "they were read by an older page reader",
    gone: "they did not open last time",
    refused: "a sign-in was refused there",
};

/**
 * The run's explanations (§4.3), each only when its fact was recorded, in the order a reader follows the run: what was reused, what was
 * looked at again and why, what ran fresh, and the AI. The reuse-off warnings, the reused list and the figures are shown apart.
 */
export function runLines(k: Knowledge): string[] {
    const r = k.reused;
    const run = k.run;
    const lines: string[] = [];
    if (run?.waited) lines.push("Waited for another run exploring this site, then reused its pages.");
    if (r.pagesFromMemory) lines.push(`Reused previously discovered navigation: started from ${plural(r.pagesFromMemory.pages, "known page")}${r.pagesFromMemory.gone ? `; ${plural(r.pagesFromMemory.gone, "known page is", "known pages are")} gone now and ${r.pagesFromMemory.gone === 1 ? "was" : "were"} left out` : ""}.`);
    if (r.signIn) lines.push(`Went straight to the sign-in page${r.signIn.path ? ` ${r.signIn.path}` : ""}${r.signIn.since ? ` known since ${r.signIn.since.slice(0, 10)}` : ""}; the form was still filled and the sign-in checked.`);
    if (r.understanding?.pages) lines.push(`${plural(r.understanding.pages, "unchanged page was", "unchanged pages were")} not sent to the AI again${r.understanding.of ? ` (of ${r.understanding.of})` : ""}.`);
    if (r.requirements?.total) lines.push(`${r.requirements.inAreas} of ${plural(r.requirements.total, "requirement")} reached the planning of the pages they are about; ${r.requirements.catchAll} were planned in a pass of their own.`);
    if (run?.casesReused?.reused) lines.push(`Reused test cases of ${plural(run.casesReused.reused, "unchanged requirement")}; wrote new ones for ${run.casesReused.generated}.`);
    // Changed pages by name when the run recorded them (N3); an older run only counted them.
    const changed = run?.changedPaths ?? [];
    if (changed.length) lines.push(`Looked at ${pathList(changed)} again because ${changed.length === 1 ? "its" : "their"} structure changed.`);
    else if (r.changed) lines.push(`${plural(r.changed, "page had", "pages had")} changed since the last exploration and ${r.changed === 1 ? "was" : "were"} tried again.`);
    // Why stored pages were stale before the run (N2); the crawler counts those as expired too, so only the rest is said to be old.
    const stale = run?.stale;
    if (stale) for (const [kind, n] of Object.entries(stale.reasons) as Array<[StaleKind, number]>) if (n > 0 && STALE_BECAUSE[kind]) lines.push(`Looked at ${plural(n, "page")} again because ${STALE_BECAUSE[kind]}.`);
    const expired = Math.max(0, r.expired - (stale?.pages ?? 0));
    if (expired) lines.push(`${plural(expired, "page was", "pages were")} tried again because the earlier results were more than 30 days old or reused 5 times in a row.`);
    if (r.reprobed) lines.push(`${plural(r.reprobed, "page was", "pages were")} tried again after reuse was switched off.`);
    // The agent's fresh-check sentence; reused cases already say how many were written.
    if (run?.freshChecks && !run.casesReused?.reused) lines.push(run.freshChecks);
    const misses = k.cacheSavings?.misses;
    if (misses) lines.push(`Asked the AI again ${misses === 1 ? "once" : `${misses} times`} because the question differed from any kept answer.`);
    return lines;
}

/** True when the card has something to say about this run: pages, a reuse fact, reused cases or AI figures (§5.2). */
export function hasKnowledge(k: Knowledge): boolean {
    const r = k.reused;
    const run = k.run;
    const s = k.cacheSavings;
    const fact = r.pagesFromMemory || r.signIn || r.understanding?.pages || r.requirements?.total || r.changed || r.expired || r.reprobed;
    const runFact = run && (run.casesReused || run.waited || run.changedPaths.length || run.stale);
    return Boolean(k.siteMap.pages.length || k.reuseOff.length || r.pages.length || fact || runFact || (s && (s.aiCalls || s.aiCallsSaved || s.lookups)));
}

/* ---------- The Workspace's "Knowledge and reuse" (GET /api/projects/:id/knowledge) ---------- */

export interface ProjectKnowledgePage {
    pageKey: string;
    path: string;
    title: string;
    route: string;
    state: "fresh" | "stale";
    reason?: string;
    staleKind?: StaleKind;
    updatedAt: string;
    changedAt?: string | null;
    signedIn: boolean;
    visitor: boolean;
}

export interface ProjectKnowledge {
    status: "empty" | "fresh" | "needs-look";
    summary: {
        pages: number;
        routes: number;
        understood: number;
        reusable: number;
        fresh: number;
        stale: number;
        staleBy: Record<StaleKind, number>;
        signedIn: number;
        visitor: number;
        updatedAt: string | null;
        updatedBy: { agentId: string; agentName: string; jobId: string } | null;
    };
    pages: ProjectKnowledgePage[];
    pagesMore?: number;
    activity: Array<{ at: string; jobId: string; agentId: string | null; agentName: string | null; line: string }>;
    byAgent: Array<{ agentId: string; agentName: string; jobId: string; at: string; line: string }>;
    duplicatesPrevented: number;
    /** Left out for people who may not see AI usage. */
    cacheSavings?: {
        window: string;
        appLevel: { callsAvoided: number; callsMade: number; lookups: number | null; misses: number | null; savedInputTokens: number; savedOutputTokens: number };
        provider: { cacheReadTokens: number; cacheWriteTokens: number; inputTokens: number; readPercent: number | null };
        /** Null when there is no usage row; a USD figure is null when no priced model had that saving. */
        estimate: { appLevelUsd: number | null; providerUsd: number | null; unpricedModels: number; personalKeyRowsLeftOut: boolean; method: { appLevel: string; provider: string } } | null;
    };
}

/** The status word (§4.1). */
export const statusOf = (k: Pick<ProjectKnowledge, "status" | "summary">): { label: string; tone: "neutral" | "success" | "warning" } =>
    k.status === "empty" ? { label: "Nothing known yet", tone: "neutral" } : k.status === "fresh" ? { label: "Up to date", tone: "success" } : { label: `${plural(k.summary.stale, "page")} will be looked at again`, tone: "warning" };

/** "48 pages on 30 routes are known (12 seen signed in); the AI understands 40; 31 have observations later runs reuse." */
export const knownSentence = (s: ProjectKnowledge["summary"]): string =>
    `${plural(s.pages, "page")} on ${plural(s.routes, "route")} ${s.pages === 1 ? "is" : "are"} known${s.signedIn ? ` (${s.signedIn} seen signed in)` : ""}; the AI understands ${s.understood}; ${s.reusable} ${s.reusable === 1 ? "has" : "have"} observations later runs reuse.`;

const STALE_BADGE: Record<StaleKind, string> = { refresh: "Refresh asked", refused: "Refused for a sign-in", gone: "No longer opens", detector: "Older page reader", notSeen: "Not seen for 30 days" };

/** Why a stale page will be looked at again (engine/memory/knowledge.ts freshnessOf's kind), as a short badge phrase. */
export const staleBadge = (kind: StaleKind | undefined): string => (kind && STALE_BADGE[kind]) || "Will be looked at again";

/** "$1.24", "less than $0.01". */
export const usd = (n: number): string => (n > 0 && n < 0.01 ? "less than $0.01" : `$${n.toFixed(2)}`);
