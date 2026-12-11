/**
 * PF6, the representative end-to-end check of brief §7 and §8 "Verify that": a real platform, worker and Responsive UI agent run.
 * Everything is present: the agent runs, with a ready preflight stored on the job (existing behaviour not broken). A blocked run and the
 * dry run are in tests/platform/preflight/preflight-agents.test.ts (the lifecycle).
 * Expected values: brief §2 and §7, CONTRACT §4 (PREFLIGHT_BLOCKED, progress_json.preflight, served as job.progress.preflight, a "preflight" event) and §6.
 *
 * Local execution mode (the engine runs in the worker), scripted model (no AI spend). Fixture port 5873. Starts browsers, so under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/preflight/preflight-e2e-lifecycle.test.ts
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { isPreflightBlocked } from "../../../src/engine/preflight/types.js";
import { layersOnlyLlm } from "../../../src/eval/bench/layers-only.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { Worker } from "../../../src/platform/worker.js";

const PORT = 5873;
const UP = `http://localhost:${PORT}`;
const page = (title: string, body: string) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const site = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url?.startsWith("/about") ? page("About", "<p>About us.</p><a href='/'>Home</a>") : page("Home", "<p>Welcome.</p><a href='/about'>About</a>"));
});

let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let worker: Worker;
let dir = "";
let pid = "";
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
    platform.llm = layersOnlyLlm();
    server = await buildServer(platform);
    worker = new Worker({ ...platform, makeLlm: () => layersOnlyLlm() } as never, 200);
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

describe("everything present", () => {
    it("runs the agent as before, with a ready preflight on the job", async () => {
        const { job } = await runAgent("responsive-ui", UP);
        expect(job.status, job.error ?? "").toMatch(/COMPLETED/);
        expect(isPreflightBlocked(job.error)).toBe(false);
        expect(["ready", "degraded"]).toContain(job.progress?.preflight?.readiness);
        expect(job.progress?.preflight.items.find((i: any) => i.id === "browser.launch")?.result).toBe("ready");
    }, 600_000);
});

