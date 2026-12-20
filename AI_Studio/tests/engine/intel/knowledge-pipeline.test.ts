/**
 * Shared project knowledge (Knowledge & Caching Phase 1) through real jobs: queue -> worker -> real discovery of a local site -> scripted
 * model -> page_knowledge (knowledge-store.ts) -> the next run's known pages (job-runner.ts knownRequestOf) -> the discovery claim
 * (knowledge-claim.ts). One describe per acceptance criterion, each on its own project:
 *   (a) two separate agent runs: the second starts from the first's pages, even after a later model that knows fewer pages;
 *   (b) a run started by person B reuses what person A's run discovered;
 *   (c) two different agents read the same page knowledge, and each keeps its own results;
 *   (d) one page changes: only its row changes and is probed again; the other rows stay valid and are reused; a refresh of one page
 *       probes only that page again;
 *   (e) two jobs started at once: one explores, the other waits and reuses; a crashed holder does not block the next run;
 *   (f) isolation: a signed-in run's rows hold no credential and are not served to a visitor run;
 *   (g) a project with no rows explores from scratch: its latest model is not stood in (quality round 2026-12-11, ai-cache-3).
 * Fixture site: port 7491 (tests/fixtures/reuse-site.ts, its own heading switch changes one page). Run under the browser lock:
 *   node scripts/with-lock.mjs browser -- node node_modules/vitest/vitest.mjs run tests/engine/intel/knowledge-pipeline.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { ScenarioSchema } from "../../../src/engine/spec/schema.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { loadMemory, saveMemory } from "../../../src/platform/knowledge/memory-store.js";
import { buildServer } from "../../../src/platform/server.js";
import { Worker } from "../../../src/platform/worker.js";
import { DEFAULT_JOB_OPTIONS, type Credentials } from "../../../src/platform/repo.js";
import { agentRunOptions, type AgentId } from "../../../src/platform/testing-agents/agents.js";
import { accessContextOf, KnowledgeStore } from "../../../src/platform/knowledge/store.js";
import { discoveryClaimKey, tryClaim } from "../../../src/platform/knowledge/claim.js";
import { testPerson } from "../../helpers/personal-runner.js";
import { REUSE_SITE_USER, startReuseSite, type ReuseSite } from "../../fixtures/reuse-site.js";

const PORT = 7491;
const URL = `http://127.0.0.1:${PORT}`;
let site: ReuseSite;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let worker: Worker;
let dir: string;
let knowledge: KnowledgeStore;

const toolQueue: Array<{ tool: string; input: Record<string, unknown> }> = [];
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const model = new MockLanguageModelV3({
    doGenerate: async () => {
        const next = toolQueue.shift();
        if (!next) return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] };
        return { content: [{ type: "tool-call" as const, toolCallId: `c${Math.random()}`, toolName: next.tool, input: JSON.stringify(next.input) }], finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] };
    },
});
const scripted = (): LlmClient => ({
    modelName: "scripted-knowledge",
    model,
    usage: { inputTokens: 0, outputTokens: 0 },
    text: async () => "",
    object: (async ({ system }: { system: string; prompt: string }) => {
        if (/analysing a web application/.test(system)) {
            return {
                siteType: "content",
                purpose: "A few pages",
                features: ["Read pages"],
                pagePurposes: [{ path: "/a", type: "content", purpose: "Page a" }],
                journeys: [{ name: "Read page a", description: "Read page a", steps: ["Open page a"], priority: "high", pages: ["/a"], requiresAuth: false }],
                authenticationMechanisms: [],
            };
        }
        toolQueue.push({ tool: "assert", input: { check: "visible", target: { by: "role", role: "heading", value: "Page a" } } });
        toolQueue.push({ tool: "finish", input: { result: "complete", explanation: "checked" } });
        return { scenarios: [ScenarioSchema.omit({ scenarioId: true }).parse({ title: "Open page a", description: "Open", category: "Browsing", priority: "high", journey: "Read page a", startPath: "/a", expectedResults: ["Page a is shown"] })] };
    }) as LlmClient["object"],
});

const startWorker = () => {
    worker = new Worker({ ...platform, makeLlm: () => scripted() }, 100);
    worker.start();
};

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    site = await startReuseSite(PORT);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-knowledge-pipeline-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic", CONCURRENCY: "1" }));
    server = await buildServer(platform);
    knowledge = new KnowledgeStore(platform.sql);
    startWorker();
}, 60_000);

afterAll(async () => {
    await worker?.stop();
    await server?.close();
    platform?.db.close();
    site?.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const res = await server.inject({ method, url, headers, payload: payload as never });
    return { status: res.statusCode, body: res.body.startsWith("{") || res.body.startsWith("[") ? JSON.parse(res.body) : res.body };
};
type Ev = { kind: string; level: string; message: string; data: Record<string, unknown> | null };
interface Ran {
    jobId: string;
    status: string;
    events: Ev[];
    /** The "More" toggles opened during the run, per page: a page whose probes ran opened its toggle, a reused one did not. */
    opened: Record<string, number>;
}
async function waitJob(jobId: string): Promise<string> {
    for (let i = 0; i < 900; i++) {
        const job = platform.repo.getJob(jobId);
        if (job && ["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(job.status)) return job.status;
        await new Promise((r) => setTimeout(r, 300));
    }
    return "TIMEOUT";
}
const eventsOf = async (jobId: string) => platform.repo.listEvents(jobId, 0, 10_000) as unknown as Ev[];
const ev = (r: Ran, kind: string) => r.events.find((x) => x.kind === kind);
/** Known pages the crawl started from: every page but the start page, which it opens anyway. */
const SEEDS = 5;
const ALL_OPENED = { a: 1, b: 1, c: 1, d: 1, e: 1, home: 1 };
const PAGES = ["/", "/a", "/b", "/c", "/d", "/e"];

let n = 0;
/** A project as the projects route makes it (straight into the table: the people made for criterion b close the open server's routes). */
async function newProject(credentials?: Credentials): Promise<{ projectId: string; appId: string }> {
    const owner = platform.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")?.id ?? null;
    const projectId = `kp${++n}-${Math.random().toString(36).slice(2, 6)}`;
    const at = new Date().toISOString();
    platform.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", projectId, owner, projectId, at, at);
    return { projectId, appId: platform.repo.createApplication(projectId, URL, {}, credentials) };
}

/** The page switches no test here needs (each would add work, not reuse): the agent's own switch is turned back on by agentRunOptions. */
const QUIET = { healthChecks: false, securityChecks: false, performanceChecks: false, inputChecks: false, contractChecks: false, accessChecks: false, visionChecks: false, accessibility: false };

/** Queues one run of one agent, as the Workspace's Run button makes it (agentRunOptions), on the web only. */
async function queue(projectId: string, appId: string, agentId: AgentId, o: { startedBy?: { kind: string; id: string | null }; options?: Record<string, unknown> } = {}): Promise<string> {
    const base = { ...DEFAULT_JOB_OPTIONS, ...QUIET, maxPages: 10, targets: ["web" as const], ...o.options };
    const options = { ...agentRunOptions(agentId, base, { targets: ["web"] }), startedBy: o.startedBy ?? { kind: "key", id: null } };
    return (await platform.repo.createJob(projectId, appId, options as never)).id;
}
async function finish(jobId: string, openedBefore?: Map<string, number>): Promise<Ran> {
    const status = await waitJob(jobId);
    const opened: Record<string, number> = {};
    for (const [k, v] of [...site.more.entries()].sort()) {
        const d = v - (openedBefore?.get(k) ?? 0);
        if (d) opened[k] = d;
    }
    return { jobId, status, events: await eventsOf(jobId), opened };
}
async function run(projectId: string, appId: string, agentId: AgentId, o: Parameters<typeof queue>[3] = {}): Promise<Ran> {
    toolQueue.length = 0;
    site.more.clear();
    const r = await finish(await queue(projectId, appId, agentId, o));
    expect(r.status, JSON.stringify(r.events.filter((e) => e.level !== "info"))).not.toMatch(/FAILED|TIMEOUT/);
    return r;
}
const rowsOf = (projectId: string) => platform.db.all<Record<string, unknown>>("SELECT * FROM page_knowledge WHERE project_id = ? ORDER BY page_key", projectId);
const pathOfKey = (k: unknown) => new globalThis.URL(String(k)).pathname;
/** The pages whose earlier probe results the run took (its probes_reused event), or none. */
const reusedPaths = (r: Ran) => ((ev(r, "probes_reused")?.data?.paths as string[] | undefined) ?? []).slice().sort();
const toggleOf = (p: string) => (p === "/" ? "home" : p.slice(1));

describe("(a) knowledge is kept and reused across separate agent runs", () => {
    it("a second run starts from the first's pages and takes their probe results, even after a later model knows fewer pages", async () => {
        const { projectId, appId } = await newProject();
        const first = await run(projectId, appId, "accessibility");
        expect(first.opened).toEqual(ALL_OPENED);
        const rows = rowsOf(projectId);
        expect(rows.map((r) => pathOfKey(r.page_key))).toEqual(PAGES);
        expect(rows.every((r) => r.access === "visitor" && r.probes_json && r.job_id === first.jobId)).toBe(true);
        // A later run that saw one page only (a narrower run of another agent): the latest model now knows one page; the shared knowledge
        // still knows six, and the next run is handed all six.
        const latest = platform.repo.getLatestCrawledAppModel(projectId)!;
        platform.repo.setAppModel(appId, { ...latest, pages: latest.pages.filter((p) => p.path === "/a") });
        expect(platform.repo.getLatestCrawledAppModel(projectId)!.pages).toHaveLength(1);
        expect(rowsOf(projectId)).toHaveLength(PAGES.length);
        const third = await run(projectId, appId, "performance");
        expect(ev(third, "pages_from_memory")!.data!.pages).toBe(SEEDS);
        const reused = reusedPaths(third);
        expect(reused.length).toBeGreaterThanOrEqual(3);
        // A reused page's toggle was not opened again: its menus and validation messages came from the knowledge.
        for (const p of reused) expect(third.opened[toggleOf(p)], p).toBeUndefined();
    }, 600_000);
});

describe("(b) different people, one project knowledge", () => {
    it("a run person B starts reuses the pages person A's run discovered, and the summary is the project's", async () => {
        const { projectId, appId } = await newProject();
        const a = testPerson(platform);
        const b = testPerson(platform);
        const byA = await run(projectId, appId, "accessibility", { startedBy: { kind: "user", id: a.id } });
        expect(byA.opened).toEqual(ALL_OPENED);
        const byB = await run(projectId, appId, "accessibility", { startedBy: { kind: "user", id: b.id } });
        expect(platform.repo.getJob(byB.jobId)!.options.startedBy).toMatchObject({ kind: "user", id: b.id });
        expect(ev(byB, "pages_from_memory")!.data!.pages).toBe(SEEDS);
        const reused = reusedPaths(byB);
        expect(reused.length).toBeGreaterThanOrEqual(3);
        for (const p of reused) expect(byB.opened[toggleOf(p)], p).toBeUndefined();
        // No person in the rows; the project's members read the same knowledge (GET …/knowledge is behind the project's read check).
        expect(Object.keys(rowsOf(projectId)[0]!).some((c) => /person|user|owner|started/.test(c))).toBe(false);
        const asA = await call("GET", `/api/projects/${projectId}/knowledge`, undefined, { authorization: `Bearer ${a.token}` });
        const asB = await call("GET", `/api/projects/${projectId}/knowledge`, undefined, { authorization: `Bearer ${b.token}` });
        expect([asA.status, asB.status]).toEqual([200, 200]);
        const summary = asA.body.summary;
        expect(asB.body.summary).toEqual(summary);
        expect(asB.body.pages).toEqual(asA.body.pages);
        expect(summary).toMatchObject({ pages: PAGES.length, fresh: PAGES.length, stale: 0, visitor: PAGES.length, signedIn: 0 });
        expect(JSON.stringify(asA.body)).not.toMatch(/probes|headings|"apis"/);
    }, 600_000);
});

describe("(c) different agents share page knowledge, never each other's results", () => {
    it("Accessibility then Performance: the second reads the first's pages; each job keeps its own agent, checks and tests", async () => {
        const { projectId, appId } = await newProject();
        const a11y = await run(projectId, appId, "accessibility");
        const perf = await run(projectId, appId, "performance");
        expect(ev(perf, "pages_from_memory")!.data!.pages).toBe(SEEDS);
        expect(reusedPaths(perf).length).toBeGreaterThanOrEqual(3);
        const jobA = platform.repo.getJob(a11y.jobId)!;
        const jobP = platform.repo.getJob(perf.jobId)!;
        expect([jobA.options.agentId, !!jobA.options.accessibility, !!jobA.options.performanceChecks]).toEqual(["accessibility", true, false]);
        expect([jobP.options.agentId, !!jobP.options.accessibility, !!jobP.options.performanceChecks]).toEqual(["performance", false, true]);
        // Each job's tests are its own; nothing of the first was copied to the second.
        const testsOf = (jobId: string) => platform.db.all<{ id: string; type: string }>("SELECT id, type FROM test_cases WHERE job_id = ?", jobId);
        const idsA = new Set(testsOf(a11y.jobId).map((t) => t.id));
        for (const t of testsOf(perf.jobId)) expect(idsA.has(t.id)).toBe(false);
        // The accessibility job wrote its own accessibility tests; the performance job wrote none of that kind.
        expect(testsOf(a11y.jobId).some((t) => /accessib/i.test(t.type)), JSON.stringify(testsOf(a11y.jobId))).toBe(true);
        expect(testsOf(perf.jobId).some((t) => /accessib/i.test(t.type)), JSON.stringify(testsOf(perf.jobId))).toBe(false);
        // The knowledge holds no agent's results: no timings, no axe results.
        const all = JSON.stringify(rowsOf(projectId));
        expect(all).not.toMatch(/loadMs|axe|violations|wcag/i);
    }, 600_000);
});

describe("(d) one page changes: only that page is refreshed", () => {
    it("the changed page's row is replaced and probed again; the others stay valid and are reused; a refresh of one page re-probes only it", async () => {
        const { projectId, appId } = await newProject();
        await run(projectId, appId, "accessibility");
        const before = new Map(rowsOf(projectId).map((r) => [pathOfKey(r.page_key), r]));
        await new Promise((r) => setTimeout(r, 20)); // timestamps move forward
        site.heading["/c"] = "Page c, renamed";
        let changed: Ran;
        try {
            changed = await run(projectId, appId, "ux");
        } finally {
            delete site.heading["/c"];
        }
        const after = new Map(rowsOf(projectId).map((r) => [pathOfKey(r.page_key), r]));
        expect([...after.keys()]).toEqual(PAGES);
        const c0 = before.get("/c")!;
        const c1 = after.get("/c")!;
        expect(c1.fp).not.toBe(c0.fp);
        expect(c1.changed_at).toBeTruthy();
        expect(changed.opened.c).toBe(1);
        expect(reusedPaths(changed)).not.toContain("/c");
        for (const p of PAGES.filter((x) => x !== "/c")) {
            const r0 = before.get(p)!;
            const r1 = after.get(p)!;
            expect([r1.fp, r1.ufp, r1.changed_at, r1.stale_reason, r1.apis_json, r1.first_seen_at], p).toEqual([r0.fp, r0.ufp, null, null, r0.apis_json, r0.first_seen_at]);
            expect(String(r1.validated_at) > String(r0.validated_at), p).toBe(true);
        }
        expect(reusedPaths(changed).length).toBeGreaterThanOrEqual(3);
        // A refresh of one page (knowledge-store refresh): the next run probes that page again, and still reuses the others.
        expect(await knowledge.refresh(projectId, { pageKey: String(after.get("/d")!.page_key) }, "refresh asked")).toBe(1);
        const refreshed = await run(projectId, appId, "ux");
        expect(refreshed.opened.d).toBe(1);
        expect(reusedPaths(refreshed)).not.toContain("/d");
        expect(reusedPaths(refreshed).length).toBeGreaterThanOrEqual(3);
        const d = rowsOf(projectId).find((r) => pathOfKey(r.page_key) === "/d")!;
        expect(d.stale_reason).toBeNull();
    }, 900_000);
});

describe("(e) two runs at once explore the site once", () => {
    it("two jobs queued together: one explores, the other waits for it and reuses its pages", async () => {
        const { projectId, appId } = await newProject();
        toolQueue.length = 0;
        site.more.clear();
        // Straight into the queue, as the API process and a worker process could both make one (no 409 between them), and a second
        // worker beside the first, as a second worker process: each takes one of the two jobs.
        const second = new Worker({ ...platform, makeLlm: () => scripted() }, 100);
        second.start();
        let r1: Ran, r2: Ran;
        try {
            const [j1, j2] = await Promise.all([queue(projectId, appId, "accessibility"), queue(projectId, appId, "performance")]);
            [r1, r2] = await Promise.all([finish(j1), finish(j2)]);
        } finally {
            await second.stop();
        }
        // Both ran at the same time: the second started before the first had finished.
        const [a, b] = [platform.repo.getJob(r1.jobId)!, platform.repo.getJob(r2.jobId)!];
        expect(String(b.startedAt) < String(a.finishedAt) && String(a.startedAt) < String(b.finishedAt), JSON.stringify([a.startedAt, a.finishedAt, b.startedAt, b.finishedAt])).toBe(true);
        expect([r1.status, r2.status]).not.toContain("FAILED");
        const waited = [r1, r2].filter((r) => ev(r, "discovery_wait"));
        expect(waited, "exactly one run waited").toHaveLength(1);
        const waiter = waited[0]!;
        expect(ev(waiter, "discovery_wait")!.message).toMatch(/Another run is exploring this site; waiting so its pages are reused/);
        expect(ev(waiter, "pages_from_memory")!.data!.pages).toBe(SEEDS);
        const reused = reusedPaths(waiter);
        expect(reused.length).toBeGreaterThanOrEqual(3);
        // Every reused page's toggle was opened once in all: by the run that explored, never again by the one that waited.
        for (const p of reused) expect(site.more.get(toggleOf(p)), p).toBe(1);
        expect(rowsOf(projectId)).toHaveLength(PAGES.length);
    }, 900_000);

    it("a holder whose worker crashed (its lease ran out) does not block the next run", async () => {
        const { projectId, appId } = await newProject();
        await worker.stop();
        let crashed: string;
        try {
            crashed = await queue(projectId, appId, "accessibility");
            // The crashed run: still DISCOVERING, its lease long gone, out of attempts (so it is given up, not run again), holding the claim.
            platform.db.run("UPDATE generation_jobs SET status = 'DISCOVERING', lease_owner = 'dead-worker', lease_until = ?, attempts = 3 WHERE id = ?", Date.now() - 60_000, crashed);
            const key = discoveryClaimKey(new globalThis.URL(URL).origin, "visitor");
            expect(await tryClaim(platform.sql, projectId, key, crashed, Date.now() - 120_000)).toEqual({ acquired: true });
        } finally {
            startWorker();
        }
        const next = await run(projectId, appId, "performance");
        // It took the dead holder's claim over and explored.
        expect(next.opened).toEqual(ALL_OPENED);
        expect(rowsOf(projectId)).toHaveLength(PAGES.length);
        expect(platform.db.get<{ job_id: string }>("SELECT job_id FROM knowledge_claims WHERE project_id = ?", projectId)!.job_id).toBe(next.jobId);
        expect(platform.repo.getJob(crashed)!.status).not.toBe("DISCOVERING");
    }, 600_000);
});

describe("(f) sensitive information stays isolated", () => {
    it("a signed-in run's rows hold no credential and are kept under its sign-in; a visitor run of the project gets none of them", async () => {
        const creds = { username: REUSE_SITE_USER.email, password: REUSE_SITE_USER.password };
        const { projectId, appId } = await newProject(creds);
        // The sign-in page is linked from nowhere: the project's memory names it, as after an earlier sign-in (orchestrator.ts). The memory
        // is saved by a run that reads the application with AI; a rule-based agent's run reads none and saves none (understanding_skipped).
        await run(projectId, platform.repo.createApplication(projectId, URL, {}), "test-generation");
        const mem = loadMemory(platform.db, projectId, URL).knowledge!;
        saveMemory(platform.db, { projectId, knowledge: { ...mem, loginPath: "/members/enter" }, changes: null });
        site.reset();
        const signed = await run(projectId, appId, "security");
        expect(site.signIns).toBeGreaterThanOrEqual(1);
        const main = accessContextOf(projectId, { signedIn: true, username: creds.username });
        const mainRows = rowsOf(projectId).filter((r) => r.access === main);
        expect(mainRows.length, JSON.stringify(signed.events.filter((e) => /login|sign/i.test(e.kind)))).toBeGreaterThan(0);
        expect(mainRows.map((r) => pathOfKey(r.page_key))).toContain("/members");
        // No credential, session or account e-mail in any column of any row; the account is a hash.
        const all = JSON.stringify(rowsOf(projectId));
        for (const secret of [creds.password, creds.username, "member=ok", "reuser"]) expect(all, secret).not.toContain(secret);
        expect(new Set(rowsOf(projectId).map((r) => r.access))).toEqual(new Set(["visitor", main]));
        // A visitor run of the same project starts from the visitor rows only: /members (seen signed in) is not handed to it.
        const visitorApp = platform.repo.createApplication(projectId, URL, {});
        const visitor = await run(projectId, visitorApp, "accessibility");
        expect(ev(visitor, "pages_from_memory")!.data!.pages).toBe(SEEDS);
        expect(visitor.events.some((e) => /\/members\b/.test(e.message) && e.kind === "probes_reused")).toBe(false);
        expect((await knowledge.knownPages(projectId, new globalThis.URL(URL).origin, "visitor"))!.pages.map((p) => p.path)).not.toContain("/members");
    }, 900_000);
});

// Quality round 2026-12-11, ai-cache-3: the latest model no longer stands in for missing rows ("Forget what we learned" must forget).
describe("(g) a project with no knowledge yet explores from scratch", () => {
    it("with no rows, the next run does not start from its latest model's pages, probes every page and fills the knowledge", async () => {
        const { projectId, appId } = await newProject();
        await run(projectId, appId, "accessibility");
        // As a project explored before knowledge rows, or after Forget: a latest model, no knowledge rows.
        platform.db.run("DELETE FROM page_knowledge WHERE project_id = ?", projectId);
        const again = await run(projectId, appId, "accessibility");
        expect(ev(again, "pages_from_memory")).toBeUndefined();
        expect(reusedPaths(again)).toEqual([]);
        expect(again.opened).toEqual(ALL_OPENED);
        // And it fills the knowledge for the run after.
        expect(rowsOf(projectId)).toHaveLength(PAGES.length);
    }, 600_000);
});
