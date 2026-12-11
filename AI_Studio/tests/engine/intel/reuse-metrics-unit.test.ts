/**
 * The reuse metric definitions (knowledge-cache Phase 3, PHASE_3_DESIGN.md §4; src/platform/knowledge/reuse-metrics.ts). Expected values come from
 * the definitions: rates with their denominators, "not counted" (null) when a run did not record a fact, app-level calls avoided never
 * added to provider cache tokens, money only as a labelled estimate from priced company-key rows, an unpriced model never $0.
 */
import { describe, expect, it } from "vitest";
import { cacheSavingsOf, caseReuseOf, freshChecksOf, knowledgeStatusOf, refreshReason, REUSE_LINE_KINDS, reuseLineOf, runReuseOf, staleOfRun, type ReuseEvent, type UsageTotals } from "../../../src/platform/knowledge/reuse-metrics.js";

const at = (s: number) => new Date(Date.UTC(2026, 10, 29, 9, 0, s)).toISOString();
const e = (kind: string, data: unknown, s = 0, stage = "discovery"): ReuseEvent => ({ kind, stage, data, createdAt: at(s) });
const visits = (...paths: string[]) => paths.map((p, i) => e("page_visited", { url: `https://shop.test${p}` }, i + 1));

describe("one run", () => {
    it("rates use distinct visited pages as the denominator", () => {
        const r = runReuseOf([...visits("/", "/a", "/b", "/a"), e("pages_from_memory", { pages: 2, gone: 0 }, 5), e("probes_reused", { pages: 1, paths: ["/"], actionsSkipped: 7 }, 6)]);
        expect(r.pagesVisited).toBe(3);
        expect(r.routeReuse).toBeCloseTo(2 / 3);
        expect(r.interactionReuse).toBeCloseTo(1 / 3);
        expect(r.actionsSkipped).toBe(7);
        expect(r.discoveryMs).toBe(5000);
    });

    it("a fact the run did not record is null, never 0", () => {
        expect(runReuseOf([])).toEqual({ pagesVisited: null, pagesReused: null, routeReuse: null, interactionReuse: null, newPages: null, actionsSkipped: null, discoveryMs: null, lookups: null, misses: null, waited: null });
        // An older run's probes_reused without actionsSkipped: not counted.
        expect(runReuseOf([e("probes_reused", { pages: 2, paths: [] })]).actionsSkipped).toBeNull();
    });

    it("new pages are the last tally; misses sum the cache summaries; waits are counted", () => {
        const r = runReuseOf([
            e("knowledge_recorded", { added: 1, validated: 0, changed: 0, gone: 0, signedIn: false }),
            e("knowledge_recorded", { added: 3, validated: 2, changed: 0, gone: 0, signedIn: false }),
            e("response_cache_summary", { lookups: 4, hits: 1, misses: 3 }, 0, "orchestration"),
            e("response_cache_summary", { lookups: 2, hits: 2, misses: 0 }, 0, "orchestration"),
            e("discovery_wait", { holderJobId: "j1" }),
        ]);
        expect([r.newPages, r.lookups, r.misses, r.waited]).toEqual([3, 6, 3, 1]);
    });

    it("artifact reuse is Test Case Generation's reused ÷ (reused + generated)", () => {
        expect(caseReuseOf([e("cases_reused", { reused: 9, generated: 1 }, 0, "planning")])).toEqual({ reused: 9, generated: 1, rate: 0.9 });
        expect(caseReuseOf([])).toBeNull();
        expect(freshChecksOf("test-generation", 1)).toBe("Test cases were written for 1 new or changed requirement.");
        expect(freshChecksOf("accessibility")).toBe("Every accessibility check ran fresh on this run.");
    });

    it("the runs-list line says what was reused, and nothing when nothing was", () => {
        const line = reuseLineOf([...visits("/", "/a", "/b"), e("probes_reused", { pages: 2, changed: 1, changedPaths: ["/b"], paths: [] }), e("knowledge_recorded", { added: 1 }), e("knowledge_stale", { pages: 1, reasons: { refresh: 1 }, paths: ["/a"] })]);
        expect(line).toBe("Reused 2 of 3 pages · 1 new page · 1 looked at again because it changed · 1 looked at again as asked");
        expect(reuseLineOf([e("cases_reused", { reused: 5, generated: 2 })])).toBe("Reused cases of 5 of 7 requirements");
        expect(reuseLineOf(visits("/"))).toBeNull();
        // MM-LIVE B9: a Retry that carried on from the failed run's pages says so.
        expect(reuseLineOf([e("exploration_resumed", { pages: 40, apis: 48, stage: "discovered" })])).toBe("Carried on from the earlier run: its 40 pages not explored again");
        expect(reuseLineOf([e("exploration_resumed", { pages: 1, apis: 0, stage: "understood" }), e("understanding_resumed", {})])).toBe("Carried on from the earlier run: its 1 page not explored again, nor read by the AI again");
        expect(reuseLineOf([e("cases_reused", { reused: 0, generated: 4 })])).toBeNull();
    });

    it("a repeat run says how many unchanged pages the AI did not read again (MM-LIVE uxB: 0 answers reused, 33 of 40 pages not sent)", () => {
        const uxB = [...visits("/", "/a"), e("probes_reused", { pages: 2, paths: [] }), e("understanding_reused", { pages: 33, of: 40 }, 9, "analysis")];
        expect(reuseLineOf(uxB)).toBe("33 of 40 pages not read by the AI again · Reused 2 of 2 pages");
        // The route loads only these kinds: each event the line reads must be in the list, or the line is never shown.
        for (const kind of ["understanding_reused", "exploration_resumed", "understanding_resumed"]) expect(REUSE_LINE_KINDS).toContain(kind);
    });
});

describe("stale reasons", () => {
    it("writes the refresh route's reason with a date and no person, and reads a run's stale pages by kind", () => {
        expect(refreshReason(new Date("2026-11-29T10:00:00Z"))).toBe("refresh asked on 2026-11-29");
        expect(staleOfRun([e("knowledge_stale", { pages: 2, reasons: { refresh: 1, notSeen: 1 }, paths: ["/a", "/b"] })])).toEqual({ pages: 2, reasons: { refresh: 1, notSeen: 1, detector: 0, gone: 0, refused: 0 }, paths: ["/a", "/b"] });
    });

    it("the status word", () => {
        expect(knowledgeStatusOf({ pages: 0, stale: 0 })).toBe("empty");
        expect(knowledgeStatusOf({ pages: 3, stale: 0 })).toBe("fresh");
        expect(knowledgeStatusOf({ pages: 3, stale: 1 })).toBe("needs-look");
    });
});

const row = (o: Partial<UsageTotals>): UsageTotals => ({ model: "m", billingOwner: "crowd4test", calls: 0, cachedCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, savedInputTokens: 0, savedOutputTokens: 0, ...o });
const PRICE = { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.2, cacheWritePerMTok: 2.5 };

describe("AI savings: two kinds, never summed", () => {
    it("calls avoided come from cached calls only, provider tokens from cache reads and writes only", () => {
        // A row with both kinds: neither figure takes the other's numbers.
        const s = cacheSavingsOf([row({ calls: 5, cachedCalls: 2, inputTokens: 1000, cacheReadTokens: 400, cacheWriteTokens: 100, savedInputTokens: 3000, savedOutputTokens: 300 })], new Map(), { lookups: 4, misses: 2 });
        expect(s.appLevel).toEqual({ callsAvoided: 2, callsMade: 5, lookups: 4, misses: 2, savedInputTokens: 3000, savedOutputTokens: 300 });
        expect(s.provider).toEqual({ cacheReadTokens: 400, cacheWriteTokens: 100, inputTokens: 1000, readPercent: 40 });
    });

    it("estimates each kind apart at the model's price, with the method", () => {
        const s = cacheSavingsOf([row({ model: "m", cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, savedInputTokens: 1_000_000, savedOutputTokens: 100_000 })], new Map([["m", PRICE]]), { lookups: null, misses: null });
        // App level: 1M × $2 + 0.1M × $10, no cache discount. Provider: 1M × ($2 − $0.20) − 1M × ($2.50 − $2).
        expect(s.estimate).toMatchObject({ appLevelUsd: 3, providerUsd: 1.3, unpricedModels: 0, personalKeyRowsLeftOut: false });
        expect(s.estimate!.method.appLevel).toMatch(/^Estimated: .*no cache discount/);
        expect(s.estimate!.method.provider).toMatch(/^Estimated: /);
    });

    it("an unpriced model is counted as unpriced, never as $0; missing cache prices give no provider estimate", () => {
        const s = cacheSavingsOf([row({ model: "free?", savedInputTokens: 500 }), row({ model: "half", cacheReadTokens: 10 })], new Map([["half", { inputPerMTok: 1, outputPerMTok: 1 }]]), { lookups: null, misses: null });
        expect(s.estimate).toMatchObject({ appLevelUsd: null, providerUsd: null, unpricedModels: 2 });
    });

    it("work on a personal key is left out of money, and kept in the counts", () => {
        const s = cacheSavingsOf([row({ billingOwner: "personal", model: "m", cachedCalls: 3, savedInputTokens: 1_000_000 })], new Map([["m", PRICE]]), { lookups: null, misses: null });
        expect(s.appLevel.callsAvoided).toBe(3);
        expect(s.estimate).toMatchObject({ appLevelUsd: null, personalKeyRowsLeftOut: true });
    });

    it("no usage at all: no estimate, and the read share is not counted", () => {
        const s = cacheSavingsOf([], new Map(), { lookups: null, misses: null });
        expect(s.estimate).toBeNull();
        expect(s.provider.readPercent).toBeNull();
    });
});
