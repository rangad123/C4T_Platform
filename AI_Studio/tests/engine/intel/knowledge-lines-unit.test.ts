/**
 * The plain sentences of "What the explorer knows" and the Workspace's "Knowledge and reuse" (web/src/features/explore/knowledge.ts,
 * PHASE_3_DESIGN.md §4.1–§4.3): each sentence comes from its own recorded fact, and none appears without it. Browser-free.
 */
import { describe, expect, it } from "vitest";
import { hasKnowledge, knownSentence, pathList, runLines, staleBadge, statusOf, type Knowledge, type KnowledgeRun, type ProjectKnowledge } from "../../../web/src/features/explore/knowledge.js";

const bare = (): Knowledge => ({
    siteMap: { pages: [], from: "events" },
    reused: { pages: [], total: 0, spotChecked: 0, expired: 0, changed: 0, reprobed: 0, signIn: null, pagesFromMemory: null, understanding: null, requirements: null, memory: null },
    reuseOff: [],
    thumbnails: { keep: true, count: 0 },
});
const run = (over: Partial<KnowledgeRun> = {}): KnowledgeRun => ({ running: false, agentId: null, discoveryMs: null, newPages: null, changedPaths: [], stale: null, waited: false, casesReused: null, actionsSkipped: null, freshChecks: null, ...over });
const stale = (reasons: Partial<Record<"refresh" | "notSeen" | "detector" | "gone" | "refused", number>>) => {
    const r = { refresh: 0, notSeen: 0, detector: 0, gone: 0, refused: 0, ...reasons };
    return { pages: Object.values(r).reduce((a, b) => a + b, 0), reasons: r, paths: [] };
};

describe("runLines: one sentence per recorded fact", () => {
    it("says nothing for a run that recorded nothing, and the card stays hidden", () => {
        expect(runLines(bare())).toEqual([]);
        expect(runLines({ ...bare(), run: run() })).toEqual([]);
        expect(hasKnowledge({ ...bare(), run: run() })).toBe(false);
    });

    it("names the pages looked at again because their structure changed, five by name then a count", () => {
        expect(runLines({ ...bare(), run: run({ changedPaths: ["/checkout"] }) })).toEqual(["Looked at /checkout again because its structure changed."]);
        expect(runLines({ ...bare(), run: run({ changedPaths: ["/a", "/b"] }) })).toEqual(["Looked at /a and /b again because their structure changed."]);
        expect(pathList(["/1", "/2", "/3", "/4", "/5", "/6", "/7"])).toBe("/1, /2, /3, /4, /5 and 2 more");
        // An older run only counted them.
        const k = bare();
        k.reused.changed = 2;
        expect(runLines(k)).toEqual(["2 pages had changed since the last exploration and were tried again."]);
    });

    it("says why stored pages were looked at again, and does not call refreshed pages expired", () => {
        const k = { ...bare(), run: run({ stale: stale({ refresh: 2, notSeen: 1 }) }) };
        k.reused.expired = 4; // the crawler counts the 3 stale rows as expired too: 1 is left
        expect(runLines(k)).toEqual([
            "Looked at 2 pages again because someone asked for a refresh.",
            "Looked at 1 page again because they were not seen for 30 days.",
            "1 page was tried again because the earlier results were more than 30 days old or reused 5 times in a row.",
        ]);
        expect(runLines({ ...bare(), run: run({ stale: stale({ detector: 3 }) }) })).toEqual(["Looked at 3 pages again because they were read by an older page reader."]);
    });

    it("says what was reused: navigation, waiting for another run, test cases", () => {
        const k = { ...bare(), run: run({ waited: true }) };
        k.reused.pagesFromMemory = { pages: 9, gone: 0 };
        expect(runLines(k)).toEqual(["Waited for another run exploring this site, then reused its pages.", "Reused previously discovered navigation: started from 9 known pages."]);
        const written = "Test cases were written for 2 new or changed requirements.";
        expect(runLines({ ...bare(), run: run({ agentId: "test-generation", casesReused: { reused: 5, generated: 2 }, freshChecks: written }) })).toEqual(["Reused test cases of 5 unchanged requirements; wrote new ones for 2."]);
        // Nothing reused: the agent's own sentence says how many it wrote.
        expect(runLines({ ...bare(), run: run({ agentId: "test-generation", casesReused: { reused: 0, generated: 2 }, freshChecks: written }) })).toEqual([written]);
    });

    it("adds the run's own fresh-check sentence, after what was reused", () => {
        const k = bare();
        k.reused.pagesFromMemory = { pages: 3, gone: 0 };
        const a11y = runLines({ ...k, run: run({ agentId: "accessibility", freshChecks: "Every accessibility check ran fresh on this run." }) });
        expect(a11y).toEqual(["Reused previously discovered navigation: started from 3 known pages.", "Every accessibility check ran fresh on this run."]);
        expect(runLines({ ...k, run: run({ agentId: "accessibility" }) })).toEqual(["Reused previously discovered navigation: started from 3 known pages."]);
    });

    it("counts AI misses only when the run counted them", () => {
        const s = { aiCalls: 3, inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReadPercent: 0, aiCallsSaved: 2 };
        expect(runLines({ ...bare(), cacheSavings: { ...s, lookups: 5, misses: 3 } })).toEqual(["Asked the AI again 3 times because the question differed from any kept answer."]);
        expect(runLines({ ...bare(), cacheSavings: { ...s, lookups: 1, misses: 1 } })).toEqual(["Asked the AI again once because the question differed from any kept answer."]);
        expect(runLines({ ...bare(), cacheSavings: { ...s, lookups: null, misses: null } })).toEqual([]);
    });

    it("shows the card for a requirements-only run that reused cases, with no pages", () => {
        expect(hasKnowledge({ ...bare(), run: run({ casesReused: { reused: 1, generated: 0 } }) })).toBe(true);
    });
});

describe("the Workspace section's words", () => {
    const summary = (over: Partial<ProjectKnowledge["summary"]> = {}): ProjectKnowledge["summary"] => ({ pages: 48, routes: 30, understood: 40, reusable: 31, fresh: 45, stale: 3, staleBy: { refresh: 3, notSeen: 0, detector: 0, gone: 0, refused: 0 }, signedIn: 12, visitor: 36, updatedAt: null, updatedBy: null, ...over });

    it("the status word follows the rows", () => {
        expect(statusOf({ status: "empty", summary: summary({ pages: 0 }) }).label).toBe("Nothing known yet");
        expect(statusOf({ status: "fresh", summary: summary({ stale: 0 }) })).toEqual({ label: "Up to date", tone: "success" });
        expect(statusOf({ status: "needs-look", summary: summary() })).toEqual({ label: "3 pages will be looked at again", tone: "warning" });
    });

    it("the one sentence", () => {
        expect(knownSentence(summary())).toBe("48 pages on 30 routes are known (12 seen signed in); the AI understands 40; 31 have observations later runs reuse.");
        expect(knownSentence(summary({ pages: 1, routes: 1, signedIn: 0, understood: 0, reusable: 1 }))).toBe("1 page on 1 route is known; the AI understands 0; 1 has observations later runs reuse.");
    });

    it("a stale page's kind as a short phrase", () => {
        expect(staleBadge("refresh")).toBe("Refresh asked");
        expect(staleBadge("notSeen")).toBe("Not seen for 30 days");
        expect(staleBadge("detector")).toBe("Older page reader");
        expect(staleBadge("gone")).toBe("No longer opens");
        expect(staleBadge("refused")).toBe("Refused for a sign-in");
        expect(staleBadge(undefined)).toBe("Will be looked at again");
    });
});
