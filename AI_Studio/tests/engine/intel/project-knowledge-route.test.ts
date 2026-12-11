/**
 * GET /api/projects/:id/knowledge (knowledge-cache Phase 3, PHASE_3_DESIGN.md §3.1) on a real platform. Knowledge, events and usage are
 * seeded through the real stores: KnowledgeStore.recordCrawl, repo.addEvent, UsageStore.addUsage and setPrice.
 *
 * - Counts are per page (rows of every access context merged): 4 pages on 4 routes, 2 stale (one gone signed out, one refused for a
 *   sign-in with no account named); a page is fresh only when all its rows are.
 * - Every member gets the same summary, pages, activity and byAgent; a member without ai_studio.usage.view gets no cacheSavings.
 * - cacheSavings keeps app-level calls avoided apart from provider cache tokens, estimates money from priced company-key rows only.
 * - No structure, probes, fingerprints or access hashes leave the route. A non-member gets 404. The job route gains `run` and the cache
 *   summary's lookups and misses; the agent runs list gains `reuseLine`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeStore } from "../../../src/platform/knowledge/store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { UsageStore } from "../../../src/platform/ai/usage-store.js";
import { model, page } from "../../fixtures/knowledge-model.js";
import { memberProject, routeWorld, type RouteWorld } from "../../fixtures/knowledge-route-platform.js";

let w: RouteWorld;
let PA: string;
let jobUx: string;
let jobA11y: string;

beforeAll(async () => {
    w = await routeWorld("aitp-project-knowledge-");
    PA = await memberProject(w, "Knowledge alpha");
    const { repo } = w.platform;
    const appA = repo.createApplication(PA, "https://shop.example.com", {});
    // Two finished runs: the Accessibility agent's (older) and the UX agent's (newer, which recorded the knowledge last).
    jobA11y = (await repo.createJob(PA, appA, { ...DEFAULT_JOB_OPTIONS, targets: ["web"], agentId: "accessibility" } as never)).id;
    jobUx = (await repo.createJob(PA, appA, { ...DEFAULT_JOB_OPTIONS, targets: ["web"], agentId: "ux" } as never)).id;
    repo.setJobStatus(jobA11y, "COMPLETED");
    repo.setJobStatus(jobUx, "COMPLETED");

    const store = new KnowledgeStore(repo.db.sql);
    // Signed out, /account no longer opens: the page is stale although its signed-in row is fresh.
    await store.recordCrawl(PA, model([page("/"), page("/cart"), page("/account", { status: 404 })]), { jobId: jobA11y, access: "visitor", secrets: [] });
    await store.recordCrawl(PA, model([page("/"), page("/account", { probedAt: undefined }), page("/admin", { status: 403 })]), { jobId: jobUx, access: "main:0123456789ab", secrets: [] });

    const ev = (job: string, stage: string, kind: string, data: unknown) => repo.addEvent(job, { stage, kind, message: kind, data } as never);
    for (const p of ["/", "/account", "/admin"]) ev(jobUx, "discovery", "page_visited", { url: `https://shop.example.com${p}` });
    ev(jobUx, "discovery", "probes_reused", { pages: 1, spotChecked: 0, expired: 0, changed: 0, paths: ["/"], actionsSkipped: 4 });
    ev(jobUx, "discovery", "knowledge_recorded", { added: 2, validated: 1, changed: 0, gone: 1, signedIn: true });
    ev(jobUx, "discovery", "discovery_wait", { holderJobId: jobA11y });
    ev(jobUx, "orchestration", "response_cache_summary", { lookups: 5, hits: 2, misses: 3, kept: 3, notKept: {} });

    const usage = new UsageStore(w.platform.db);
    usage.setPrice("m-priced", { inputPerMTok: 1, outputPerMTok: 5, cachedInputPerMTok: 0.1, cacheWritePerMTok: 1.25 });
    const add = (job: string, model: string, d: Record<string, unknown>, billing?: { owner: "personal"; personId: string }) =>
        usage.addUsage({ jobId: job, projectId: PA, purpose: "planning", model, at: new Date(), calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, images: 0, estimatedCalls: 0, ...d, ...(billing ? { billing } : {}) } as never);
    add(jobUx, "m-priced", { calls: 3, inputTokens: 10_000, outputTokens: 800, cacheReadTokens: 4000, cacheWriteTokens: 2000, cachedCalls: 2, savedInputTokens: 1000, savedOutputTokens: 500 });
    add(jobUx, "m-unpriced", { cachedCalls: 1, savedInputTokens: 100, savedOutputTokens: 10 });
    add(jobA11y, "m-priced", { calls: 1, inputTokens: 500, cachedCalls: 4, savedInputTokens: 9000, savedOutputTokens: 900 }, { owner: "personal", personId: "someone" });
}, 60_000);

afterAll(async () => w?.close());

const get = (token: string, id = PA) => w.as(token, "GET", `/api/projects/${id}/knowledge`);

describe("the project's knowledge and reuse", () => {
    it("counts pages once across sign-ins, says which are stale and why, and names no account", async () => {
        const r = await get("t-usage");
        expect(r.status).toBe(200);
        expect(r.body.status).toBe("needs-look");
        expect(r.body.summary).toMatchObject({ pages: 4, routes: 4, fresh: 2, stale: 2, staleBy: { refresh: 0, notSeen: 0, detector: 0, gone: 1, refused: 1 }, signedIn: 3, visitor: 3, reusable: 2 });
        expect(r.body.summary.updatedBy).toEqual({ agentId: "ux", agentName: "UX Testing Agent", jobId: jobUx });
        // Stale first, then by path.
        expect(r.body.pages.map((p: { path: string; state: string }) => [p.path, p.state])).toEqual([
            ["/account", "stale"],
            ["/admin", "stale"],
            ["/", "fresh"],
            ["/cart", "fresh"],
        ]);
        expect(r.body.pages[0]).toMatchObject({ reason: "no longer opens (HTTP 404)", staleKind: "gone", signedIn: true, visitor: true });
        expect(r.body.pages[1]).toMatchObject({ reason: "refused for a sign-in", staleKind: "refused" });
        expect(r.body.pages[2]).toMatchObject({ signedIn: true, visitor: true });
        expect(r.body.pagesMore).toBe(0);
        // Nothing of a row's content or identity hashes.
        for (const word of ["probes", "structure", "\"fp\"", "ufp", "main:", "apis", "Heading of", "menu item"]) expect(r.raw).not.toContain(word);
    });

    it("tells each agent's latest run and the recent activity in one line, and counts waits as duplicates prevented", async () => {
        const r = await get("t-usage");
        expect(r.body.byAgent).toEqual([
            { agentId: "ux", agentName: "UX Testing Agent", jobId: jobUx, at: expect.any(String), line: "Reused 1 of 3 pages · 2 new pages · waited for another run, then reused its pages" },
            { agentId: "accessibility", agentName: "Accessibility Testing Agent", jobId: jobA11y, at: expect.any(String), line: "Nothing was reused on this run." },
        ]);
        expect(r.body.activity).toEqual([{ at: expect.any(String), jobId: jobUx, agentId: "ux", agentName: "UX Testing Agent", line: "Reused 1 of 3 pages · 2 new pages · waited for another run, then reused its pages" }]);
        expect(r.body.duplicatesPrevented).toBe(1);
    });

    it("keeps calls avoided apart from provider cache tokens, and estimates money only from priced company-key rows", async () => {
        const s = (await get("t-usage")).body.cacheSavings;
        expect(s.window).toBe("30 days");
        // Every row counts (no model is named in a count), the personal one too.
        expect(s.appLevel).toEqual({ callsAvoided: 7, callsMade: 4, lookups: 5, misses: 3, savedInputTokens: 10_100, savedOutputTokens: 1410 });
        expect(s.provider).toEqual({ cacheReadTokens: 4000, cacheWriteTokens: 2000, inputTokens: 10_500, readPercent: 38 });
        // 1,000 × $1 + 500 × $5 per million; 4,000 × ($1 − $0.10) − 2,000 × ($1.25 − $1) per million. The unpriced model is not $0.
        expect(s.estimate).toMatchObject({ appLevelUsd: 0.0035, providerUsd: 0.0031, unpricedModels: 1, personalKeyRowsLeftOut: true });
        expect(s.estimate.method.appLevel).toMatch(/^Estimated/);
    });

    it("is the same for every member; one who may not see AI usage gets no savings figures", async () => {
        const a = (await get("t-usage")).body;
        const b = await get("t-viewer");
        expect(b.status).toBe(200);
        expect(b.body.cacheSavings).toBeUndefined();
        for (const k of ["status", "summary", "pages", "pagesMore", "activity", "byAgent", "duplicatesPrevented"]) expect(JSON.stringify(b.body[k])).toBe(JSON.stringify(a[k]));
        expect(b.raw).not.toMatch(/Usd|Tokens|callsAvoided/);
    });

    it("is a 404 for someone who is not a member", async () => {
        expect((await get("t-outsider")).status).toBe(404);
    });
});

describe("the run's own reuse facts", () => {
    it("the job route says what this run reused, and the cache summary's lookups and misses for people who may see AI usage", async () => {
        const r = await w.as("t-usage", "GET", `/api/projects/${PA}/jobs/${jobUx}/knowledge`);
        expect(r.status).toBe(200);
        expect(r.body.run).toMatchObject({ running: false, agentId: "ux", newPages: 2, changedPaths: [], stale: null, waited: true, casesReused: null, actionsSkipped: 4, freshChecks: "Health checks and the screen review ran fresh." });
        expect(typeof r.body.run.discoveryMs).toBe("number");
        expect(r.body.cacheSavings).toMatchObject({ lookups: 5, misses: 3, notKept: 0, aiCallsSaved: 3 });
        const v = await w.as("t-viewer", "GET", `/api/projects/${PA}/jobs/${jobUx}/knowledge`);
        expect(v.body.cacheSavings).toBeUndefined();
        expect(v.body.run.newPages).toBe(2);
    });

    it("the agent's runs list carries one reuse line per run", async () => {
        const store = (await import("../../../src/platform/testing-agents/routes.js")).testingAgentsOf(w.platform, w.platform.repo);
        await store.set(PA, ["ux", "accessibility"], "test");
        const r = await w.as("t-usage", "GET", `/api/projects/${PA}/workspace/ux/runs`);
        expect(r.status).toBe(200);
        expect(r.body.map((j: { jobId: string; reuseLine: string | null }) => [j.jobId, j.reuseLine])).toEqual([[jobUx, "Reused 1 of 3 pages · 2 new pages · waited for another run, then reused its pages"]]);
    });
});

describe("a project with many recorded events", () => {
    it("still shows its newest run's reuse when the window holds more events than one request reads", async () => {
        const PB = await memberProject(w, "Knowledge busy");
        const { repo } = w.platform;
        const app = repo.createApplication(PB, "https://busy.example.com", {});
        const old = (await repo.createJob(PB, app, { ...DEFAULT_JOB_OPTIONS, targets: ["web"], agentId: "accessibility" } as never)).id;
        // More page visits than the route reads (50,000), all of an older run.
        repo.db.run(
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50001)
             INSERT INTO agent_events (job_id, stage, kind, level, message, data_json, created_at)
             SELECT ?, 'discovery', 'page_visited', 'info', 'visited', '{"url":"https://busy.example.com/p' || i || '"}', ? FROM n`,
            old,
            new Date().toISOString(),
        );
        const newest = (await repo.createJob(PB, app, { ...DEFAULT_JOB_OPTIONS, targets: ["web"], agentId: "ux" } as never)).id;
        repo.addEvent(newest, { stage: "discovery", kind: "probes_reused", message: "probes_reused", data: { pages: 3, spotChecked: 0, expired: 0, changed: 0, paths: [] } } as never);
        const r = await get("t-usage", PB);
        expect(r.status).toBe(200);
        expect(r.body.activity.find((a: { jobId: string }) => a.jobId === newest)?.line).toBe("Reused 3 pages");
    }, 60_000);
});
