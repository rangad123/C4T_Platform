/**
 * Phase 1 §6: each testing agent's run starts from the project's shared knowledge (knowledge-store.ts) through job-runner's one read,
 * and its own checks still run fresh. The exploration engine is a stand-in that records the request it was given (and, for the
 * cross-user case, saves the model it "crawled"); the discovery claim (knowledge-claim.ts) is a stand-in that records its key. No
 * browser, no AI provider.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { GenerationRequest } from "../../../src/engine/orchestrator.js";

const seen = vi.hoisted(() => ({ requests: [] as unknown[], claims: [] as string[], save: undefined as unknown }));
vi.mock("../../../src/engine/orchestrator.js", async (orig) => ({
    ...(await orig<object>()),
    runGeneration: async (_ctx: unknown, req: unknown, sink: { saveModel(m: unknown): unknown; writes: { flush(): Promise<void> } }) => {
        seen.requests.push(req);
        if (seen.save) await sink.saveModel(seen.save);
        return { model: null, testsGenerated: 0, testsValidated: 0, testsFailedValidation: 0, testsNeedingReview: 0, errors: [] };
    },
}));
vi.mock("../../../src/platform/knowledge/claim.js", async (orig) => ({
    ...(await orig<object>()),
    claimDiscovery: async (_sql: unknown, o: { key: string }) => {
        seen.claims.push(o.key);
        return { waitedMs: 0 };
    },
}));

// The checks before the run (preflight) would look for a browser and reach https://shop.test: like the engine, a stand-in here, all
// ready. tests/platform/preflight/preflight-e2e-lifecycle.test.ts runs them for real.
vi.mock("../../../src/platform/preflight/service.js", async (orig) => ({
    ...(await orig<object>()),
    preflightForJob: async () => ({ version: 1, agentId: null, mode: "generate", checkedAt: new Date().toISOString(), durationMs: 0, where: "server", items: [], readiness: "ready", reducedCoverage: [] }),
}));

const { loadConfig } = await import("../../../src/config.js");
const { bootstrap } = await import("../../../src/platform/bootstrap.js");
const { runJob } = await import("../../../src/platform/runs/job-runner.js");
const { DEFAULT_JOB_OPTIONS } = await import("../../../src/platform/repo.js");
const { agentRunOptions } = await import("../../../src/platform/testing-agents/agents.js");
const { accessContextOf, KnowledgeStore } = await import("../../../src/platform/knowledge/store.js");
const { forgetMemory } = await import("../../../src/platform/knowledge/memory-store.js");
const { RESPONSIVE_VIEWPORT_IDS } = await import("../../../src/engine/validation/variants.js");
const { testPerson } = await import("../../helpers/personal-runner.js");
import type { AgentId } from "../../../src/platform/testing-agents/agents.js";

const ORIGIN = "https://shop.test";
const at = new Date().toISOString();
const page = (p: string, extra: Record<string, unknown> = {}) => ({
    url: `${ORIGIN}${p}`, path: p, title: p, type: "content", purpose: "", depth: p === "/" ? 0 : 1, status: 200, headings: [p], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [], discovery: 2, probedAt: at, loadMs: 1234, ...extra,
});
const api = (p: string) => ({ method: "GET", path: p, source: "network", statuses: [200], requiresAuth: false, usedIn: [] });
/** A crawl of `paths`; each page caused one GET of /api<path>. */
const modelOf = (paths: string[]): AppModel =>
    ({
        url: ORIGIN, origin: ORIGIN, siteType: "shop", purpose: "A shop", features: [],
        pages: paths.map((p) => page(p, { interactions: [{ method: "GET", path: `/api${p === "/" ? "/home" : p}`, status: 200 }] })),
        navigation: [], apis: paths.map((p) => api(`/api${p === "/" ? "/home" : p}`)),
        authentication: { required: false, mechanisms: [], loggedIn: false }, journeys: [], externalDependencies: [], documentedTestCases: [],
        stats: { pagesVisited: paths.length, pagesSkipped: 0, apisFound: paths.length, durationMs: 1 },
    }) as unknown as AppModel;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-knowledge-agents-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "knowledge-agents-secret-key-0123456789abcd" }));
const knowledge = new KnowledgeStore(platform.sql);
afterAll(() => {
    platform.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
    seen.requests.length = 0;
    seen.claims.length = 0;
    seen.save = undefined;
});

let n = 0;
function project(credentials?: { username: string; password: string }): { projectId: string; appId: string } {
    const owner = platform.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
    const projectId = `pk${++n}`;
    platform.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", projectId, owner, projectId, at, at);
    const appId = platform.repo.createApplication(projectId, ORIGIN, {}, credentials);
    return { projectId, appId };
}

/** One run of one agent, as the Workspace's Run button starts it; returns the request the engine got and the job's id. */
async function run(projectId: string, appId: string, agentId: AgentId, startedBy: Record<string, unknown> = { kind: "key" }): Promise<{ req: GenerationRequest; jobId: string }> {
    await platform.repo.createJob(projectId, appId as never, { ...agentRunOptions(agentId, { ...DEFAULT_JOB_OPTIONS }, {}), startedBy } as never);
    const job = platform.repo.claimNextJob(60_000, "w-knowledge")!;
    await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm, makeLlm: () => platform.llm }, job, "w-knowledge");
    expect(seen.requests, platform.repo.getJob(job.id)?.error ?? "").toHaveLength(1);
    return { req: seen.requests[0] as GenerationRequest, jobId: job.id };
}
const pathsOf = (req: GenerationRequest) => (req.knownPages?.pages ?? []).map((p) => p.path).sort();
const visitor = "visitor" as const;
const claimKey = (access: string) => `discover:web:${ORIGIN}:${access}`;

describe("each agent reads the project's shared page knowledge, and still runs its own checks", () => {
    it("Test Case Generation: routes, structure and navigation from earlier runs; still plan-only", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/", "/cart"]), { jobId: "earlier", access: visitor, secrets: [] });
        const { req } = await run(projectId, appId, "test-generation");
        expect(pathsOf(req)).toEqual(["/", "/cart"]);
        expect(req.knownPages!.origin).toBe(ORIGIN);
        expect(req.planOnly).toBe(true);
        expect(seen.claims).toEqual([claimKey(visitor)]);
    });

    it("Accessibility: pages, elements and probes; its axe audits still run with every rule", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/", "/cart"]), { jobId: "earlier", access: visitor, secrets: [] });
        const { req } = await run(projectId, appId, "accessibility");
        expect(pathsOf(req)).toEqual(["/", "/cart"]);
        expect(req.knownPages!.pages.find((p) => p.path === "/cart")!.probes.interactions).toHaveLength(1);
        expect(req.accessibility).toBe(true);
        expect(req.a11yAllRules).toBe(true);
    });

    it("UX: routes and pages; its health checks still run", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/", "/about"]), { jobId: "earlier", access: visitor, secrets: [] });
        const { req } = await run(projectId, appId, "ux");
        expect(pathsOf(req)).toEqual(["/", "/about"]);
        expect(req.healthChecks).toBe(true);
    });

    it("Responsive UI: the desktop page knowledge only; its own viewport sizes still run", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/"]), { jobId: "earlier", access: visitor, secrets: [] });
        const { req } = await run(projectId, appId, "responsive-ui");
        expect(pathsOf(req)).toEqual(["/"]);
        expect(req.variants).toEqual([...RESPONSIVE_VIEWPORT_IDS]);
        expect(req.visual).toBe(true);
        // Nothing viewport-specific is in the shared rows.
        expect(platform.db.all<{ env: string }>("SELECT DISTINCT env FROM page_knowledge WHERE project_id = ?", projectId).map((r) => r.env)).toEqual(["chromium-desktop"]);
    });

    it("Security: only the structure its own sign-in saw, never another context's; its access checks still run", async () => {
        const { projectId, appId } = project({ username: "alice@shop.test", password: "pw-alice-1" });
        const alice = accessContextOf(projectId, { signedIn: true, username: "alice@shop.test" });
        const bob = accessContextOf(projectId, { signedIn: true, username: "bob@shop.test" });
        await knowledge.recordCrawl(projectId, modelOf(["/", "/account"]), { jobId: "a", access: alice, secrets: [] });
        await knowledge.recordCrawl(projectId, modelOf(["/", "/bob-only"]), { jobId: "b", access: bob, secrets: [] });
        await knowledge.recordCrawl(projectId, modelOf(["/", "/public-only"]), { jobId: "v", access: visitor, secrets: [] });
        const { req } = await run(projectId, appId, "security");
        expect(pathsOf(req)).toEqual(["/", "/account"]);
        expect(req.securityChecks).toBe(true);
        expect(req.accessChecks).toBe(true);
        expect(seen.claims).toEqual([claimKey(alice)]);
    });

    it("API: the captured endpoints of every earlier crawl (more than the latest model has); no page discovery claimed", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/", "/cart"]), { jobId: "one", access: visitor, secrets: [] });
        await knowledge.recordCrawl(projectId, modelOf(["/", "/orders"]), { jobId: "two", access: visitor, secrets: [] });
        platform.repo.setAppModel(appId, modelOf(["/", "/orders"]));
        const { req } = await run(projectId, appId, "api");
        expect(req.targets).toEqual(["api"]);
        expect(req.knownApis!.apis.map((a) => a.path).sort()).toEqual(["/api/cart", "/api/home", "/api/orders"]);
        expect(seen.claims).toEqual([]);
    });

    it("Performance: page discovery only; timings are measured fresh (no stored load time reaches the run)", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/", "/cart"]), { jobId: "earlier", access: visitor, secrets: [] });
        const { req } = await run(projectId, appId, "performance");
        expect(pathsOf(req)).toEqual(["/", "/cart"]);
        expect(req.performanceChecks).toBe(true);
        expect(JSON.stringify(req.knownPages)).not.toContain("loadMs");
        expect(JSON.stringify(platform.db.all("SELECT * FROM page_knowledge WHERE project_id = ?", projectId))).not.toContain("1234");
    });
});

describe("one project, one knowledge, whoever runs", () => {
    it("a run by user B reuses pages user A's run discovered", async () => {
        const { projectId, appId } = project();
        const a = testPerson(platform);
        seen.save = modelOf(["/", "/checkout"]);
        await run(projectId, appId, "accessibility", { kind: "user", id: a.id });
        const b = testPerson(platform);
        seen.requests.length = 0;
        seen.save = undefined;
        const { req } = await run(projectId, appId, "ux", { kind: "user", id: b.id });
        expect(pathsOf(req)).toEqual(["/", "/checkout"]);
        // Read from the shared rows, not from A's model: a later model without /checkout does not hide it.
        platform.repo.setAppModel(appId, modelOf(["/"]));
        seen.requests.length = 0;
        expect(pathsOf((await run(projectId, appId, "ux", { kind: "user", id: b.id })).req)).toEqual(["/", "/checkout"]);
    });

    it("a run starts no other agent's run (no chaining)", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/"]), { jobId: "earlier", access: visitor, secrets: [] });
        await run(projectId, appId, "accessibility");
        expect(platform.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM generation_jobs WHERE project_id = ?", projectId)!.c).toBe(1);
    });
});

describe("without shared knowledge nothing is known", () => {
    it("after Forget what we learned, the latest model does not bring the forgotten pages back", async () => {
        const { projectId, appId } = project();
        const latest = modelOf(["/", "/cart"]);
        await knowledge.recordCrawl(projectId, latest, { jobId: "earlier", access: visitor, secrets: [] });
        platform.repo.setAppModel(appId, latest);
        forgetMemory(platform.db, projectId);
        const { req } = await run(projectId, appId, "accessibility");
        expect(req.knownPages).toBeUndefined();
    });

    it("rows of another sign-in only: the latest model is not stood in for them, nothing is known", async () => {
        const { projectId, appId } = project({ username: "alice@shop.test", password: "pw-alice-1" });
        await knowledge.recordCrawl(projectId, modelOf(["/", "/public"]), { jobId: "v", access: visitor, secrets: [] });
        platform.repo.setAppModel(appId, modelOf(["/", "/cart"]));
        const { req } = await run(projectId, appId, "ux");
        expect(req.knownPages).toBeUndefined();
    });

    it("Explore every page again still skips the known pages, though the claim is taken", async () => {
        const { projectId, appId } = project();
        await knowledge.recordCrawl(projectId, modelOf(["/"]), { jobId: "earlier", access: visitor, secrets: [] });
        await platform.repo.createJob(projectId, appId as never, { ...agentRunOptions("ux", { ...DEFAULT_JOB_OPTIONS, fullExploration: true }, {}), startedBy: { kind: "key" } } as never);
        const job = platform.repo.claimNextJob(60_000, "w-knowledge")!;
        await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm, makeLlm: () => platform.llm }, job, "w-knowledge");
        expect((seen.requests[0] as GenerationRequest).knownPages).toBeUndefined();
        expect(seen.claims).toEqual([claimKey(visitor)]);
    });
});
