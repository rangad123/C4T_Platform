/**
 * The recorded facts of Knowledge & Caching Phase 3 (PHASE_3_DESIGN.md §2) on real jobs: queue -> worker -> a real crawl of a local site
 * -> scripted model -> the job's events. One project, three runs:
 *   1. a first run: knowledge_recorded counts every page as new; nothing is stale yet; the response cache counts its misses;
 *   2. one page changes (/c) and someone asks for another to be looked at again (/d, the refresh the knowledge route makes):
 *      knowledge_stale says 1 page, because of a refresh, by path; probes_reused names /c as changed and counts the probe actions the reused
 *      pages' results stand for; knowledge_recorded says 1 changed and the rest confirmed;
 *   3. a spot check turns reuse off and one reused page cannot be opened again: its page_failed says reprobeFailed with its path.
 * Fixture site: port 7495 (tests/fixtures/reuse-site.ts), behind a pass-through proxy on 7496 that can fail one page's second load. Run
 * under the browser lock:
 *   node scripts/with-lock.mjs browser -- node node_modules/vitest/vitest.mjs run tests/engine/intel/knowledge-reuse-pipeline.test.ts
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import type { PageProbes } from "../../../src/engine/memory/probe-reuse.js";
import { ScenarioSchema } from "../../../src/engine/spec/schema.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { KnowledgeStore } from "../../../src/platform/knowledge/store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { refreshReason } from "../../../src/platform/knowledge/reuse-metrics.js";
import { agentRunOptions, type AgentId } from "../../../src/platform/testing-agents/agents.js";
import { Worker } from "../../../src/platform/worker.js";
import { startReuseSite, type ReuseSite } from "../../fixtures/reuse-site.js";

const SITE_PORT = 7495;
const PROXY_PORT = 7496;
const URL = `http://127.0.0.1:${PROXY_PORT}`;
let site: ReuseSite;
let proxy: http.Server;
/** Page path -> which load of it the proxy answers 404 to (1 = the first). */
const failLoad = new Map<string, number>();
const loads = new Map<string, number>();
let platform: Platform;
let worker: Worker;
let dir: string;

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
    modelName: "scripted-reuse-events",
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

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    site = await startReuseSite(SITE_PORT);
    proxy = http.createServer((req, res) => {
        const p = new globalThis.URL(req.url ?? "/", "http://x").pathname;
        const nth = (loads.get(p) ?? 0) + 1;
        loads.set(p, nth);
        if (failLoad.get(p) === nth) {
            res.writeHead(404, { "content-type": "text/plain" });
            return void res.end("not found");
        }
        const up = http.request({ host: "127.0.0.1", port: SITE_PORT, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${SITE_PORT}` } }, (a) => {
            res.writeHead(a.statusCode ?? 502, a.headers);
            a.pipe(res);
        });
        up.on("error", () => (res.writeHead(502), res.end()));
        req.pipe(up);
    });
    await new Promise<void>((r) => proxy.listen(PROXY_PORT, "127.0.0.1", () => r()));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-knowledge-reuse-pipeline-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic", CONCURRENCY: "1" }));
    worker = new Worker({ ...platform, makeLlm: () => scripted() }, 100);
    worker.start();
}, 60_000);

afterAll(async () => {
    await worker?.stop();
    platform?.db.close();
    proxy?.close();
    site?.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

type Ev = { kind: string; level: string; message: string; data: Record<string, unknown> | null };
interface Ran {
    jobId: string;
    events: Ev[];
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
const QUIET = { healthChecks: false, securityChecks: false, performanceChecks: false, inputChecks: false, contractChecks: false, accessChecks: false, visionChecks: false, accessibility: false };
async function run(projectId: string, appId: string, agentId: AgentId, extra: Record<string, unknown> = {}): Promise<Ran> {
    toolQueue.length = 0;
    site.more.clear();
    loads.clear();
    const base = { ...DEFAULT_JOB_OPTIONS, ...QUIET, maxPages: 10, targets: ["web" as const] };
    const options = { ...agentRunOptions(agentId, base, { targets: ["web"] }), ...extra, startedBy: { kind: "key", id: null } };
    const jobId = (await platform.repo.createJob(projectId, appId, options as never)).id;
    const status = await waitJob(jobId);
    const events = platform.repo.listEvents(jobId, 0, 10_000) as unknown as Ev[];
    expect(status, JSON.stringify(events.filter((e) => e.level !== "info"))).not.toMatch(/FAILED|TIMEOUT/);
    return { jobId, events, opened: Object.fromEntries(site.more.entries()) };
}
const all = (r: Ran, kind: string) => r.events.filter((e) => e.kind === kind);
const last = (r: Ran, kind: string) => all(r, kind).at(-1);
const rowsOf = (projectId: string) => platform.db.all<{ page_key: string; probes_json: string | null }>("SELECT page_key, probes_json FROM page_knowledge WHERE project_id = ? ORDER BY page_key", projectId);
const pathOfKey = (k: string) => new globalThis.URL(k).pathname;
/** The design's count (PHASE_3_DESIGN.md §2 N3), written out here from the stored probe results: one per entry of each kind. */
const actionsIn = (p: PageProbes) =>
    p.interactions.length + p.menus.length + p.dialogs.length + p.revealed.length + p.conditional.flatMap((c) => c ?? []).length + p.validation.flat().filter((v) => v !== null && v !== undefined).length;
const PAGES = ["/", "/a", "/b", "/c", "/d", "/e"];

describe("Phase 3 recorded facts on real runs", () => {
    let projectId: string;
    let appId: string;

    beforeAll(() => {
        const owner = platform.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")?.id ?? null;
        projectId = `kr-${Math.random().toString(36).slice(2, 8)}`;
        const at = new Date().toISOString();
        platform.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", projectId, owner, projectId, at, at);
        appId = platform.repo.createApplication(projectId, URL, {});
    });

    it("1: a first run records every page as new, has nothing stale, and counts its response-cache misses", async () => {
        const first = await run(projectId, appId, "accessibility");
        expect(rowsOf(projectId).map((r) => pathOfKey(r.page_key))).toEqual(PAGES);
        expect(last(first, "knowledge_recorded")!.data).toEqual({ added: 6, validated: 0, changed: 0, gone: 0, signedIn: false });
        expect(all(first, "knowledge_stale")).toHaveLength(0);
        expect(all(first, "probes_reused")).toHaveLength(0);
        const cache = last(first, "response_cache_summary")!.data as { lookups: number; hits: number; misses: number };
        expect(cache.lookups).toBeGreaterThanOrEqual(1);
        expect(cache.misses).toBe(cache.lookups - cache.hits);
        expect(cache.hits).toBe(0);
    }, 600_000);

    it("2: one page changed and one refreshed: stale by reason and path, the changed path named, the actions avoided counted", async () => {
        const knowledge = new KnowledgeStore(platform.sql);
        const before = new Map(rowsOf(projectId).map((r) => [pathOfKey(r.page_key), r]));
        // What the knowledge route's refresh does for one page (knowledge/project-routes.ts, lane P3-A): the same call and reason.
        expect(await knowledge.refresh(projectId, { pageKey: before.get("/d")!.page_key }, refreshReason(new Date()))).toBe(1);
        // /c stays renamed from here on (run 3 must see it unchanged since run 2).
        site.heading["/c"] = "Page c, renamed";
        // The UX agent with AI screen review asked for reads the pages with AI, so the job saves its model more than once (N1 below);
        // without it the UX run is rule-based and reads nothing with AI (decision 30, bench-practice-11). This test's model reads no image.
        const second = await run(projectId, appId, "ux", { visionChecks: true });
        // N2: the one stale row, because someone asked, by path.
        expect(all(second, "knowledge_stale").map((e) => e.data)).toEqual([{ pages: 1, reasons: { refresh: 1, notSeen: 0, detector: 0, gone: 0, refused: 0 }, paths: ["/d"] }]);
        expect(last(second, "knowledge_stale")!.message).toBe("1 stored page is not taken as it was this run: 1 because a refresh was asked for.");
        // The refreshed and the changed page were probed again; the others' earlier results were taken.
        expect(second.opened.d).toBe(1);
        expect(second.opened.c).toBe(1);
        const reused = last(second, "probes_reused")!.data as { paths: string[]; changedPaths: string[]; actionsSkipped: number; changed: number };
        expect(reused.paths).not.toContain("/c");
        expect(reused.paths).not.toContain("/d");
        expect(reused.paths.length).toBeGreaterThanOrEqual(3);
        for (const p of reused.paths) expect(second.opened[p.slice(1)], p).toBeUndefined();
        // N3: /c by name; the actions are what the reused pages' stored results hold.
        expect(reused.changedPaths).toEqual(["/c"]);
        expect(reused.changed).toBe(1);
        const expected = reused.paths.reduce((n, p) => n + actionsIn(JSON.parse(before.get(p)!.probes_json!) as PageProbes), 0);
        expect(expected).toBeGreaterThan(0);
        expect(reused.actionsSkipped).toBe(expected);
        // N1: one changed, the five others confirmed, nothing new or gone (the job saves its model more than once: counted once).
        expect(all(second, "knowledge_recorded").length).toBeGreaterThanOrEqual(2);
        expect(last(second, "knowledge_recorded")!.data).toEqual({ added: 0, validated: 5, changed: 1, gone: 0, signedIn: false });
        const cache = last(second, "response_cache_summary")!.data as { lookups: number; hits: number; misses: number };
        expect(cache.misses).toBe(cache.lookups - cache.hits);
    }, 600_000);

    it("3: reuse switched off by a spot check, and a reused page that cannot be opened again says reprobeFailed with its path", async () => {
        // Same fingerprints, a new validation message on /e: only its spot check sees it, after /a–/d took their earlier results.
        site.message["/e"] = "That is not an e-mail address";
        // /b opens for the crawl (its first load) and answers 404 when it is tried again (its second).
        failLoad.set("/b", 2);
        let third: Ran;
        try {
            third = await run(projectId, appId, "accessibility");
        } finally {
            delete site.message["/e"];
            delete site.heading["/c"];
            failLoad.clear();
        }
        expect(last(third, "reuse_off")!.message).toMatch(/spot check of \/e/);
        const failed = all(third, "page_failed").filter((e) => e.data?.reprobeFailed === true);
        expect(failed.map((e) => e.data)).toEqual([{ reprobeFailed: true, path: "/b" }]);
        expect(failed[0]!.message).toMatch(/^Could not try \/b again/);
        // The other page failures (none here) never carry the flag; /b keeps its earlier results and is the one page still reused.
        expect(all(third, "page_failed").filter((e) => e.data?.reprobeFailed !== true)).toHaveLength(0);
        expect((last(third, "probes_reused")!.data as { paths: string[] }).paths).toEqual(["/b"]);
        expect(last(third, "reuse_reprobed")!.data).toEqual({ pages: 3 });
    }, 600_000);
});
