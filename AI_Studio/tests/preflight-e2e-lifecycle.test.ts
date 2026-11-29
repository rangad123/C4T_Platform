/**
 * PF6, the representative end-to-end check of brief §7 and §8 "Verify that": a real platform, worker and Responsive UI agent run.
 *   - A mandatory requirement fails (the application does not answer): the agent does not execute, no AI call is made, nothing is
 *     created, the run says it did not start (never "failed with findings"), and the report says "Not tested".
 *   - Everything is present: the same agent runs, with a ready preflight stored on the job (existing behaviour not broken).
 *   - The dry run answers the same table without making a job.
 * Expected values: brief §2 and §7, CONTRACT §4 (PREFLIGHT_BLOCKED, progress_json.preflight, served as job.progress.preflight, a "preflight" event) and §6.
 *
 * Local execution mode (the engine runs in the worker), scripted model counted call by call (no AI spend). Fixture port 5873; nothing
 * listens on 5874. Starts browsers, so under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/preflight-e2e-lifecycle.test.ts
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { isPreflightBlocked, PREFLIGHT_BLOCKED } from "../src/engine/preflight/types.js";
import type { LlmClient } from "../src/engine/llm/provider.js";
import { layersOnlyLlm } from "../src/eval/bench/layers-only.js";
import { bootstrap, type Platform } from "../src/platform/bootstrap.js";
import { buildServer } from "../src/platform/server.js";
import { Worker } from "../src/platform/worker.js";

const PORT = 5873;
const UP = `http://localhost:${PORT}`;
const DOWN = "http://localhost:5874";
const page = (title: string, body: string) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const site = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url?.startsWith("/about") ? page("About", "<p>About us.</p><a href='/'>Home</a>") : page("Home", "<p>Welcome.</p><a href='/about'>About</a>"));
});

/** The scripted model, with every call counted: "no AI was used" is checked, not assumed. */
let aiCalls = 0;
function countedLlm(): LlmClient {
    const inner = layersOnlyLlm();
    return { ...inner, text: async (a) => (aiCalls++, inner.text(a)), object: (async (a: never) => (aiCalls++, inner.object(a))) as LlmClient["object"] };
}

let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let worker: Worker;
let dir = "";
let pid = "";
let blockedJob = "";
const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const r = await server.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body } as { status: number; body: any };
};
async function runAgent(agentId: string, url: string) {
    const started = await call("POST", `/api/projects/${pid}/test-generation`, { url, agentId });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const jobId = started.body.jobId as string;
    let job: any;
    for (let i = 0; i < 900; i++) {
        job = (await call("GET", `/api/test-generation/${jobId}`)).body;
        if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(job.status)) break;
        await new Promise((r) => setTimeout(r, 500));
    }
    return { jobId, job };
}

beforeAll(async () => {
    await new Promise<void>((r) => site.listen(PORT, "localhost", r));
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf6-lifecycle-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic", SCHEDULER_ENABLED: "false", EXECUTION_MODE: "local", SECRET_KEY: "pf6-lifecycle-secret-0123456789ab" } as never));
    platform.llm = countedLlm();
    server = await buildServer(platform);
    worker = new Worker({ ...platform, makeLlm: () => countedLlm() } as never, 200);
    worker.start();
    pid = platform.repo.createProject({ name: "Preflight fixture", platforms: ["web"], testingModes: ["agent"] }).id as string;
    platform.repo.createApplication(pid, UP, {});
    expect((await call("PUT", `/api/projects/${pid}/testing-agents`, { agents: ["responsive-ui"] })).status).toBe(200);
}, 60_000);

afterAll(async () => {
    await worker?.stop();
    await server?.close();
    platform?.db.close();
    await new Promise((r) => site.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("a mandatory requirement fails before the run", () => {
    it("does not start the agent, uses no AI, creates nothing, and stores why", async () => {
        aiCalls = 0;
        const { jobId, job } = await runAgent("responsive-ui", DOWN);
        blockedJob = jobId;
        expect(job.status).toBe("FAILED");
        expect(job.error.includes(PREFLIGHT_BLOCKED), job.error).toBe(true);
        expect(isPreflightBlocked(job.error)).toBe(true);
        expect(aiCalls, "no AI call before or after a blocked preflight").toBe(0);
        expect(platform.repo.listTests(pid, { jobId })).toEqual([]);
        // The table, as stored on the job: blocked, the application's row not ready, with a reason and what to do.
        expect(job.progress?.preflight?.readiness).toBe("blocked");
        const app = job.progress?.preflight.items.find((i: any) => i.kind === "app-reachable");
        expect(app, JSON.stringify(job.progress?.preflight.items)).toBeTruthy();
        expect(["missing", "incompatible"]).toContain(app.result);
        expect(String(app.reason ?? "").trim()).not.toBe("");
        expect(String(app.remediation ?? "").trim()).not.toBe("");
        // The run's events hold the preflight result, and no engine stage after it.
        const events = platform.repo.listEvents(jobId) as Array<{ kind: string; stage: string }>;
        expect(events.some((e) => e.kind === "preflight")).toBe(true);
        expect(events.filter((e) => ["discovery", "understanding", "planning", "generation", "validation"].includes(e.stage)).map((e) => `${e.stage} ${e.kind}`)).toEqual([]);
    }, 300_000);

    it("the agent's report says Not tested and lists no findings: an infrastructure failure is never an app bug", async () => {
        const r = await call("GET", `/api/projects/${pid}/workspace/responsive-ui/report?run=${blockedJob}`);
        expect(r.status).toBe(200);
        const text = JSON.stringify(r.body);
        expect(text).toMatch(/Not tested/);
        expect(r.body.findings ?? []).toEqual([]);
    });
});

describe("everything present", () => {
    it("runs the agent as before, with a ready preflight on the job", async () => {
        aiCalls = 0;
        const { job } = await runAgent("responsive-ui", UP);
        expect(job.status, job.error ?? "").toMatch(/COMPLETED/);
        expect(isPreflightBlocked(job.error)).toBe(false);
        expect(["ready", "degraded"]).toContain(job.progress?.preflight?.readiness);
        expect(job.progress?.preflight.items.find((i: any) => i.id === "browser.launch")?.result).toBe("ready");
    }, 600_000);
});

describe("the dry run", () => {
    it("answers the preflight table for the agent and starts nothing", async () => {
        const before = platform.repo.listJobs(pid).length;
        const r = await call("POST", `/api/projects/${pid}/workspace/responsive-ui/preflight`);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.version).toBe(1);
        expect(r.body.agentId).toBe("responsive-ui");
        expect(["ready", "degraded", "blocked"]).toContain(r.body.readiness);
        expect(r.body.items.length).toBeGreaterThan(0);
        expect(platform.repo.listJobs(pid).length).toBe(before);
    }, 120_000);
});
