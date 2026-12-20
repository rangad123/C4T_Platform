/**
 * An exploration whose AI reading of the application (the understanding call) failed, through real jobs: HTTP API -> queue -> worker ->
 * real discovery of a local site -> a scripted model double (never a real model). Page health checks are on in every case, so the job
 * would otherwise still create tests and end with them.
 *   - an AI model is set up and the reading call fails: the job is FAILED with one sentence naming the cause, and no test is created;
 *   - no AI model is set up: a run that needs the AI (the UX agent with screen review) does not start, and its checks before the run
 *     say the server has no AI key (r4-walk-1); nothing is created;
 *   - a rule-based agent (Accessibility) asks for no reading at all and runs its checks, also when its starter's AI key cannot be used.
 * Fixture site: port 9831 (tests/fixtures/memory-site.ts). Run under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/runs/reading-fails.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { isPreflightBlocked } from "../../../src/engine/preflight/types.js";
import { unavailableLlmClient, type LlmClient } from "../../../src/engine/llm/provider.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { Worker } from "../../../src/platform/worker.js";
import { startMemorySite, type MemorySite } from "../../fixtures/memory-site.js";

const PORT = 9831;
const URL = `http://127.0.0.1:${PORT}`;
const CAUSE = "The AI did not answer within 300 seconds";

let site: MemorySite;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let worker: Worker;
let dir: string;

let readingCalls = 0;
/** A model that is set up, whose reading call fails. */
const failing: LlmClient = {
    modelName: "scripted",
    get model(): never {
        throw new Error("no agent model in this test");
    },
    usage: { inputTokens: 0, outputTokens: 0 },
    text: async () => "",
    imageObject: async () => {
        throw new Error("no image calls in this test");
    },
    object: (async ({ system, purpose }: { system: string; purpose?: string }) => {
        if (/analysing a web application/.test(system)) {
            readingCalls++;
            // The call was paid for before it failed (the answer was unusable).
            failing.usage.inputTokens += 1000;
            failing.usage.outputTokens += 10;
            throw new Error(CAUSE);
        }
        throw new Error(`unexpected model call: ${purpose ?? system.slice(0, 60)}`);
    }) as LlmClient["object"],
};
/** What the current case's job gets. */
let client: LlmClient = failing;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    site = await startMemorySite(PORT);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-reading-fails-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic", CONCURRENCY: "1" }));
    server = await buildServer(platform);
    worker = new Worker({ ...platform, makeLlm: () => client }, 100);
    worker.start();
}, 60_000);

afterAll(async () => {
    await worker?.stop();
    await server?.close();
    platform?.db.close();
    site?.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await server.inject({ method, url, payload: payload as never });
    return { status: res.statusCode, body: res.body.startsWith("{") || res.body.startsWith("[") ? JSON.parse(res.body) : res.body };
};

/** One exploration of the site by a project tested by the AI agent. */
async function explore(name: string, agent = "ux") {
    // Not a Test Case Generation project: that one explores plan-only and makes no checks (tests/platform/agents/case-agent-plan-only.test.ts).
    // The UX agent with AI screen review asked for: without it its checks are rules and it reads nothing with AI (bench-practice-11).
    const made = await call("POST", "/api/projects", { name, platforms: ["web"], testingModes: ["agent"], agents: [agent] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    readingCalls = 0;
    const queued = await call("POST", `/api/projects/${made.body.id}/test-generation`, { url: URL, targets: ["web"], maxPages: 10, ...(agent === "ux" ? { healthChecks: true, visionChecks: true } : {}), inputChecks: false });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    let job: { status: string; error?: string | null; counters?: { llmInputTokens?: number } } | undefined;
    for (let i = 0; i < 480; i++) {
        job = (await call("GET", `/api/test-generation/${queued.body.jobId}`)).body;
        if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(job!.status)) break;
        await new Promise((r) => setTimeout(r, 400));
    }
    const events = (await call("GET", `/api/test-generation/${queued.body.jobId}/events`)).body as Array<{ kind: string; message: string }>;
    return { job: job!, tests: platform.repo.listTests(made.body.id).length, events, projectId: made.body.id as string, jobId: queued.body.jobId as string };
}

/** Waits for a job the test created itself. */
async function settled(jobId: string) {
    for (let i = 0; i < 480; i++) {
        const job = platform.repo.getJob(jobId)!;
        if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(job.status)) return job;
        await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error("the job did not end");
}

describe("a failed AI reading of the application", () => {
    it("with an AI model set up, fails the job with one sentence naming the cause; nothing is created", async () => {
        client = failing;
        const r = await explore("Reading fails");
        expect(readingCalls).toBeGreaterThan(0);
        expect(r.job.status).toBe("FAILED");
        expect(r.job.error).toBe(`The application could not be read with AI: ${CAUSE}.`);
        expect(r.tests).toBe(0);
        expect(r.events.find((e) => e.kind === "job_failed")?.message).toBe(r.job.error);
        // MM-LIVE B11: the tokens the failed run spent are on the job.
        expect(r.job.counters?.llmInputTokens).toBeGreaterThan(0);
    }, 300_000);

    it("a rule-based agent's run asks the AI nothing about the pages and makes its checks (P#9)", async () => {
        client = failing;
        const r = await explore("Reading fails, accessibility", "accessibility");
        expect(readingCalls).toBe(0);
        expect(r.job.status).toBe("COMPLETED");
        expect(r.events.some((e) => e.kind === "understanding_skipped")).toBe(true);
        expect(r.tests).toBeGreaterThan(0);

        // The same run started by someone whose AI key cannot be used (here: no longer an active person) still runs its checks.
        const first = platform.repo.getJob(r.jobId)!;
        // An earlier AI reading of the application (a Test Case Generation run's): kept on the model after this run, never wiped by it.
        const journey = { name: "Browse the shop", description: "Open the home page", steps: ["Open /"], priority: "high" as const, pages: ["/"], requiresAuth: false };
        platform.repo.setAppModel(first.applicationId, { ...platform.repo.getLatestAppModel(r.projectId)!, siteType: "shop", purpose: "Sells things", journeys: [journey] });
        const again = await platform.repo.createJob(r.projectId, first.applicationId, { ...first.options, startedBy: { kind: "user", id: "no-longer-here" } } as never);
        const done = await settled(again.id);
        expect(done.status, String(done.error)).toBe("COMPLETED");
        expect(done.error ?? null).toBeNull();
        const kept = platform.repo.getLatestAppModel(r.projectId)!;
        expect([kept.siteType, kept.journeys.map((j) => j.name)]).toEqual(["shop", ["Browse the shop"]]);
    }, 300_000);

    it("with no AI model set up, a run that needs the AI does not start, and says why", async () => {
        client = unavailableLlmClient("No AI model is set up for this platform.");
        const r = await explore("No AI");
        expect(r.job.status).toBe("FAILED");
        expect(isPreflightBlocked(r.job.error), String(r.job.error)).toBe(true);
        expect(r.job.error).toContain("This server has no AI key of its own.");
        expect(r.tests).toBe(0);
    }, 300_000);
});
