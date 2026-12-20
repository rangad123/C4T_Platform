/**
 * Sheet rows 34.3–34.5 and 35.3, 35.4, 35.7, through a real platform, worker and UX Testing Agent run: HTTP API -> queue -> worker -> a
 * real crawl of a small local site -> a scripted model double (every AI call counted) -> the agent's page checks.
 *
 * - The Create test scripts step fails after exploring and identifying the journeys (the scripts cannot be saved, a fault injected
 *   for the first run only): the run is FAILED with a reason, its progress says that step failed (never "running", never 100%).
 * - Retry runs it again from that step with the same inputs: no page is explored again and the AI does not read the application again
 *   (exploration_resumed and understanding_resumed, no page_visited, the same AI call count for the reading); the run completes.
 * - Retry is refused for a run that did not fail, and for a run that is not this agent's.
 * The UX runs ask for AI screen review: without it the UX agent runs on fixed rules and the AI reads nothing (owner decision 30).
 *
 * node scripts/with-lock.mjs browser -- npx vitest run tests/platform/agents/agent-run-retry.test.ts
 * Ports: fixture site 6765.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { Worker } from "../../../src/platform/worker.js";
import { progressPercent, retryNote } from "../../../web/src/lib/labels.js";

const PORT = 6765;
const SITE = `http://localhost:${PORT}`;
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const PAGES: Record<string, string> = {
    "/": page("Shop", `<nav><a href="/products">Products</a> <a href="/about">About</a></nav>`),
    "/products": page("Products", `<a href="/">Home</a>`),
    "/about": page("About us", `<a href="/">Home</a>`),
};
const site = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const body = PAGES[p];
    if (!body) return void res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
});

/** The scripted model: the AI reading of the application answers 2 journeys; every call is counted by kind. */
const calls = { reading: 0, analysis: 0, other: 0 };
/** While true, the reading calls every page an error page: no page is a key page, so the run makes no script (and throws nothing). */
let noKeyPages = false;
const scripted: LlmClient = {
    modelName: "scripted",
    model: undefined as never,
    usage: { inputTokens: 0, outputTokens: 0 },
    text: async () => "",
    object: (async ({ system }: { system: string }) => {
        if (/analysing a web application/.test(system)) {
            calls.reading++;
            return {
                siteType: "ecommerce",
                purpose: "A small shop",
                features: ["Browse products"],
                pagePurposes: noKeyPages ? Object.keys(PAGES).map((path) => ({ path, type: "error", purpose: "An error page" })) : [],
                journeys: [
                    { name: "Browse products", description: "Look at products", steps: ["Open products"], priority: "high", pages: ["/", "/products"], requiresAuth: false },
                    { name: "Read about the shop", description: "Read about us", steps: ["Open about"], priority: "medium", pages: ["/", "/about"], requiresAuth: false },
                ],
                authenticationMechanisms: [],
            };
        }
        if (/list what they state about its intended behaviour/.test(system)) calls.analysis++;
        else calls.other++;
        if (/list what they state about its intended behaviour/.test(system)) return { rules: [], workflows: [], roles: [], transitions: [], entities: [] };
        return { scenarios: [] };
    }) as LlmClient["object"],
};

let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let worker: Worker;
let dir = "";
let pid = "";
/** While true, saving a test script fails: the Create test scripts step cannot finish. */
let scriptsBroken = false;

const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const r = await server.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body } as { status: number; body: any };
};
const finished = async (jobId: string) => {
    for (let i = 0; i < 1200; i++) {
        const j = (await call("GET", `/api/test-generation/${jobId}`)).body;
        if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(j.status)) return j;
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("the run did not finish");
};
const events = async (jobId: string) => (await call("GET", `/api/test-generation/${jobId}/events`)).body as Array<{ kind: string; level: string; message: string }>;
const retry = (jobId: string, agentId = "ux") => call("POST", `/api/projects/${pid}/workspace/${agentId}/runs/${jobId}/retry`);

beforeAll(async () => {
    await new Promise<void>((r) => site.listen(PORT, "localhost", r));
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "agent-run-retry-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic", SCHEDULER_ENABLED: "false", EXECUTION_MODE: "local", CONCURRENCY: "1", MAX_REPAIR_ATTEMPTS: "0", VERIFY_FINDINGS: "false", SECRET_KEY: "agent-run-retry-secret-0123456789" } as never));
    platform.llm = scripted;
    // The injected fault: the repo the worker saves test scripts through refuses while scriptsBroken holds.
    const insert = platform.repo.insertTest.bind(platform.repo);
    platform.repo.insertTest = ((args: Parameters<typeof insert>[0]) => {
        if (scriptsBroken) throw new Error("The test scripts could not be saved: the disk is full.");
        return insert(args);
    }) as typeof insert;
    server = await buildServer(platform);
    worker = new Worker({ ...platform, makeLlm: () => scripted } as never, 100);
    worker.start();
    pid = platform.repo.createProject({ name: "Retry fixture", platforms: ["web"], testingModes: ["agent"] }).id as string;
    platform.repo.createApplication(pid, SITE, {});
    expect((await call("PUT", `/api/projects/${pid}/testing-agents`, { agents: ["ux", "accessibility"] })).status).toBe(200);
}, 60_000);

afterAll(async () => {
    await worker?.stop();
    await server?.close();
    platform?.db.close();
    site.close();
    fs.rmSync(dir, { recursive: true, force: true });
}, 120_000);

describe("a run whose Create test scripts step failed, then Retry", () => {
    let failedJob = "";

    it("fails with a reason, at that step, and its progress is not 100%", async () => {
        scriptsBroken = true;
        const s = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "ux", useMemory: false, visionChecks: true });
        expect(s.status, JSON.stringify(s.body)).toBe(202);
        failedJob = s.body.jobId;
        const j = await finished(failedJob);
        scriptsBroken = false;
        expect(j.status, JSON.stringify(j)).toBe("FAILED");
        expect(j.error).toMatch(/could not be saved/);
        expect(j.progress).toMatchObject({ discovery: "done", understanding: "done", generation: "failed" });
        expect(Object.values(j.progress)).not.toContain("running");
        expect(j.counters.journeysIdentified).toBe(2);
        expect(progressPercent(j)).toBeLessThan(100);
    }, 300_000);

    it("Retry reuses the exploration and the journeys, and the run completes", async () => {
        const readingBefore = calls.reading;
        // What the page says Retry keeps comes from the checkpoint stored now.
        expect((await call("GET", `/api/projects/${pid}/workspace/ux/runs/${failedJob}/retry`)).body).toEqual({ from: "reading" });
        const r = await retry(failedJob);
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(r.body.from).toBe("reading");
        const j = await finished(r.body.jobId);
        expect(["COMPLETED", "PARTIALLY_COMPLETED"], JSON.stringify(j)).toContain(j.status);
        expect(j.agentId).toBe("ux");
        expect(j.counters.testsGenerated).toBeGreaterThan(0);
        // Nothing explored again and the application not read again by the AI.
        const kinds = (await events(r.body.jobId)).map((e) => e.kind);
        expect(kinds).toEqual(expect.arrayContaining(["exploration_resumed", "understanding_resumed"]));
        expect(kinds).not.toContain("page_visited");
        expect(calls.reading).toBe(readingBefore);
        expect(j.counters.journeysIdentified).toBe(2);
        // The retried run is listed as one of the agent's runs.
        expect((await call("GET", `/api/projects/${pid}/workspace/ux/runs`)).body.map((x: any) => x.jobId)).toContain(r.body.jobId);
    }, 300_000);

    it("is refused for a run that did not fail and for a run that is not this agent's", async () => {
        const done = (await call("GET", `/api/projects/${pid}/workspace/ux/runs`)).body[0];
        expect((await retry(done.jobId)).status).toBe(409);
        expect((await retry(failedJob, "accessibility")).status).toBe(404);
        // A stopped run is continued, not retried.
        const app = platform.repo.getLatestApplicationPublic(pid)!.id as string;
        const stopped = await platform.repo.createJob(pid, app, { ...DEFAULT_JOB_OPTIONS, agentId: "ux" });
        platform.repo.setJobStatus(stopped.id, "FAILED", "Cancelled");
        expect((await retry(stopped.id)).status).toBe(409);
    }, 60_000);

    it("an older failed run whose checkpoint a newer run of the agent replaced: Retry says, and does, explore again", async () => {
        const newer = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "ux", useMemory: false, visionChecks: true });
        expect(newer.status, JSON.stringify(newer.body)).toBe(202);
        await finished(newer.body.jobId);
        expect((await call("GET", `/api/projects/${pid}/workspace/ux/runs/${failedJob}/retry`)).body).toEqual({ from: "start" });
        expect(retryNote("start")).toMatch(/explores the application again/);
        expect(retryNote("start")).not.toMatch(/reused/);
        const r = await retry(failedJob);
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(r.body.from).toBe("start");
        await finished(r.body.jobId);
        expect((await events(r.body.jobId)).map((e) => e.kind)).toContain("page_visited");
    }, 300_000);
});

// Sheet 34.5 / 35.3 (lead decision): a run that ends with no script still updates the application understanding, because the next run
// reads it (job-runner.ts appKnowledgeOf); Retry uses what that run stored and does not ask the AI to read the application's pages again.
describe("a run that made no script, then Retry", () => {
    it("analyses the application once; Retry reuses that analysis", async () => {
        const other = platform.repo.createProject({ name: "No scripts fixture", platforms: ["web"], testingModes: ["agent"] }).id as string;
        platform.repo.createApplication(other, SITE, {});
        expect((await call("PUT", `/api/projects/${other}/testing-agents`, { agents: ["ux"] })).status).toBe(200);
        noKeyPages = true;
        try {
            const before = calls.analysis;
            const s = await call("POST", `/api/projects/${other}/test-generation`, { url: SITE, agentId: "ux", useMemory: false, visionChecks: true });
            expect(s.status, JSON.stringify(s.body)).toBe(202);
            const j = await finished(s.body.jobId);
            expect(j.status, JSON.stringify(j)).toBe("FAILED");
            expect(j.error).toMatch(/No tests could be generated/);
            expect(j.progress).toMatchObject({ generation: "failed", validation: "skipped" });
            expect((await events(s.body.jobId)).map((e) => e.kind)).toContain("analysis_done");
            const analysed = calls.analysis - before;
            expect(analysed).toBeGreaterThan(0);

            const r = await call("POST", `/api/projects/${other}/workspace/ux/runs/${s.body.jobId}/retry`);
            expect(r.status, JSON.stringify(r.body)).toBe(202);
            const again = await finished(r.body.jobId);
            expect(again.status).toBe("FAILED");
            const ev = await events(r.body.jobId);
            expect(ev.find((e) => e.kind === "analysis_done")?.message).toMatch(/nothing changed/);
            expect(calls.analysis - before).toBe(analysed);
        } finally {
            noKeyPages = false;
        }
    }, 300_000);
});
