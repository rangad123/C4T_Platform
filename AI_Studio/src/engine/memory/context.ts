/**
 * The bounded "previously known" section handed to the understanding and planning prompts.
 * It is context, not instructions to skip anything: the crawl data in the same prompt stays the source of truth.
 */
import { RequirementIndex } from "../requirements/index.js";
import type { MemoryChanges, SiteKnowledge } from "./types.js";

/** Marker line tests (and logs) can look for. */
export const MEMORY_HEADING = "Previously known about this application";

/** Hard bound on the section, in characters (~1.2k tokens). */
export const MAX_CONTEXT_CHARS = 5_000;
const MAX_PAGE_LINES = 40;
const MAX_ENDPOINT_LINES = 25;
const MAX_JOURNEY_LINES = 15;

/** Each list is capped; what is left out is counted, never silently dropped. Order: pages, journeys, endpoints. */
const CAPS = [MAX_PAGE_LINES, MAX_JOURNEY_LINES, MAX_ENDPOINT_LINES];

const list = (items: string[], max: number) => (items.length > max ? `${items.slice(0, max).join("; ")}; and ${items.length - max} more` : items.join("; "));
const shownOf = (items: string[], shown: number) => (shown >= items.length ? items.join("; ") : [...items.slice(0, shown), `and ${items.length - shown} more`].join("; "));

/**
 * `relevant`: the page paths the current step works on (the crawled pages). Remembered pages, journeys and endpoints that match them
 * (BM25, requirements/index.ts) come first and are the last to be left out when the section is too long.
 */
export function memoryContext(k: SiteKnowledge, stage: "understanding" | "planning", early?: MemoryChanges, relevant: readonly string[] = []): string {
    // No analysis date: the prompt is the AI answer cache's key, and a date would make every day's prompt new.
    const head: string[] = [
        `${MEMORY_HEADING} (structural notes from an earlier analysis; context only, the crawl data below is the source of truth):`,
        `- Type: ${k.siteType || "unknown"}. Purpose: ${k.purpose || "unknown"}.`,
    ];
    if (k.loginPath) head.push(`- Sign-in page: ${k.loginPath}`);
    const groups = [
        k.pages.map((p) => ({ text: `${p.path} [${p.type}]${p.title ? ` "${p.title}"` : ""}`, doc: `${p.path} ${p.title}` })),
        k.journeys.map((j) => ({
            text: `"${j.name}" (${j.priority}${j.requiresAuth ? ", needs sign-in" : ""}${j.validated.length ? `; validated tests: ${j.validated.slice(0, 3).map((t) => `"${t}"`).join(", ")}` : ""})`,
            doc: `${j.name} ${j.pages.join(" ")}`,
        })),
        k.apis.map((a) => ({ text: `${a.method} ${a.path}`, doc: a.path })),
    ];
    const index = new RequirementIndex(groups.flatMap((g, gi) => g.map((e, at) => ({ id: `${gi}:${at}`, text: e.doc }))));
    const scores = new Map(index.search(relevant.join(" "), index.size).map((r) => [r.id, r.score]));
    // Most relevant first; equal scores keep the remembered order.
    const ranked = groups.map((g, gi) => g.map((e, at) => ({ text: e.text, score: scores.get(`${gi}:${at}`) ?? 0, at })).sort((a, b) => b.score - a.score || a.at - b.at));
    const shown = ranked.map((g, gi) => Math.min(g.length, CAPS[gi]!));
    let tail: string | undefined;
    if (early) {
        const bits = [
            early.counts.pagesAdded ? `new pages: ${list(early.pagesAdded, 10)}` : "",
            early.counts.pagesChanged ? `pages whose structure changed: ${list(early.pagesChanged, 10)}` : "",
            early.counts.pagesRemoved ? `not found in this crawl: ${list(early.pagesRemoved, 10)}` : "",
            early.counts.endpointsAdded ? `new endpoints: ${list(early.endpointsAdded, 10)}` : "",
            early.counts.endpointsRemoved ? `endpoints not seen now: ${list(early.endpointsRemoved, 10)}` : "",
        ].filter(Boolean);
        tail = `- What the new crawl shows compared with that: ${bits.length ? bits.join(" | ") : "nothing structural changed"}`;
    }
    const body = () => {
        const [pages, journeys, apis] = ranked.map((g, gi) => shownOf(g.map((e) => e.text), shown[gi]!));
        const lines = [...head];
        if (k.pages.length) lines.push(`- Pages known (${k.pages.length}): ${pages}`);
        if (k.journeys.length) lines.push(`- Journeys identified before: ${journeys}`);
        if (k.apis.length) lines.push(`- API endpoints seen: ${apis}`);
        if (tail) lines.push(tail);
        return lines.join("\n");
    };
    const rule =
        stage === "understanding"
            ? "Use this to keep journey names and wording stable where the journey still exists, and to spend your attention on what is new or changed. Do NOT describe a page, feature or journey that the crawl data does not show; a page missing from the crawl is reported as missing, never assumed."
            : "Use this to keep scenario titles stable where a validated scenario still applies, and to cover what is new or changed first. Do NOT plan scenarios for pages or controls that are not in the model above.";
    // The closing rule always survives. Too long: leave out the least relevant entry shown (on a tie the last list's last entry).
    const room = MAX_CONTEXT_CHARS - rule.length - 1;
    let text = body();
    while (text.length > room) {
        let drop = -1;
        for (let gi = 0; gi < ranked.length; gi++) if (shown[gi]! > 0 && (drop < 0 || ranked[gi]![shown[gi]! - 1]!.score <= ranked[drop]![shown[drop]! - 1]!.score)) drop = gi;
        if (drop < 0) break;
        shown[drop]!--;
        text = body();
    }
    return `${text.length > room ? `${text.slice(0, room - 1)}…` : text}\n${rule}`;
}
