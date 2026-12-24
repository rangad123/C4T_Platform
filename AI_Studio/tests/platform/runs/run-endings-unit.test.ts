/**
 * How a job ends, outside the happy path (quality round 2026-12-11, audit lane "runs"):
 *  - a job ended outside its run (a stop while queued, the runner-offline queue limit) still gets the finished-job hook: a deploy
 *    callback is sent, not left "pending" (runs-4);
 *  - a findings verification does not make a runbook's project "busy" (runs-5);
 *  - a failure while the job's AI is made ends the job at once with that reason, not after three lost workers (runs-7);
 *  - a stopped run's summary is written before its final status, which is where a live view stops reading (runs-8);
 *  - a job handed over at a graceful restart keeps its time limit from when it first started (runs-10), and a failed read of that
 *    leaves no lease renewal running, so the job can be reclaimed;
 *  - two workers that give up the same lost job end it once (one finished-job hook).
 * The engine is a stand-in (no browser, no model, no network); the jobs run through runJob.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const plan = vi.hoisted(() => ({ jobId: "", mode: "ok" as "ok" | "stop" | "wait" }));
vi.mock("../../../src/engine/orchestrator.js", async (orig) => ({
    ...(await orig<object>()),
    runGeneration: async (ctx: { signal?: AbortSignal }) => {
        const { RunnerAgentError } = await import("../../../src/platform/runners/agent-services.js");
        if (plan.mode === "stop") {
            // A person presses Stop; the runner's next call is refused, which ends the work (agent-services.ts exploreTask).
            platform.repo.requestCancel(plan.jobId);
            throw new RunnerAgentError("The run was stopped.");
        }
        if (plan.mode === "wait") {
            await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 1500);
                ctx.signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
            });
            if (ctx.signal?.aborted) throw new Error("Job cancelled");
        }
        return { model: null, testsGenerated: 1, testsValidated: 1, testsFailedValidation: 0, testsNeedingReview: 0, errors: [] };
    },
}));
vi.mock("../../../src/platform/preflight/service.js", async (orig) => ({
    ...(await orig<object>()),
    preflightForJob: async () => ({ version: 1, agentId: null, mode: "generate", checkedAt: new Date().toISOString(), durationMs: 0, where: "server", items: [], readiness: "ready", reducedCoverage: [] }),
}));

const { loadConfig } = await import("../../../src/config.js");
const { bootstrap } = await import("../../../src/platform/bootstrap.js");
const { buildServer } = await import("../../../src/platform/server.js");
const { jobOverTime, runJob } = await import("../../../src/platform/runs/job-runner.js");
const { DEFAULT_JOB_OPTIONS } = await import("../../../src/platform/repo.js");
const { getTriggerServices } = await import("../../../src/platform/automation/trigger-services.js");
const { getScheduleServices } = await import("../../../src/platform/automation/schedule-services.js");
const { getRunbookServices } = await import("../../../src/platform/automation/runbook-runner.js");

const API_KEY = "run-endings-admin-key-5c2e";
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-run-endings-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, API_KEY, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "run-endings-secret-key-0123456789" }));
// A callback receiver nobody listens on: the delivery fails fast, which is a final state as much as "sent".
getTriggerServices(platform, { delivery: { backoffMs: [], timeoutMs: 1_000 } });
const schedules = getScheduleServices(platform);
const server = await buildServer(platform);
afterAll(async () => {
    await schedules.flush();
    await server.close();
    platform.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

let n = 0;
async function newJob(over: Record<string, unknown> = {}) {
    const owner = platform.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
    const at = new Date().toISOString();
    const pid = `pe-${++n}`;
    platform.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", pid, owner, "Endings", at, at);
    const app = platform.repo.createApplication(pid, "https://shop.test", {});
    return platform.repo.createJob(pid, app, { ...DEFAULT_JOB_OPTIONS, mode: "generate", startedBy: { kind: "key" }, ...over } as never);
}
/** Claims `jobId` as a worker would (other jobs left waiting by earlier tests are ended first) and runs it. */
async function claimAndRun(jobId: string, deps: Record<string, unknown> = {}) {
    platform.db.run("UPDATE generation_jobs SET status = 'FAILED' WHERE status = 'QUEUED' AND id <> ?", jobId);
    const job = platform.repo.claimNextJob(60_000, "w-endings")!;
    expect(job.id).toBe(jobId);
    plan.jobId = jobId;
    await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm, ...deps } as never, job, "w-endings");
    return platform.repo.getJob(jobId)!;
}

describe("a job ended outside its run gets the finished-job hook (runs-4)", () => {
    it("a deploy run stopped while queued, or ended by the queue limit, sends its callback", async () => {
        for (const end of ["stop", "queue limit"] as const) {
            const job = await newJob({ trigger: "deploy" });
            const triggers = getTriggerServices(platform);
            const token = triggers.store.create(job.projectId, { label: "ci" }).record;
            triggers.store.addRun({ jobId: job.id, tokenId: token.id, callbackUrl: "http://127.0.0.1:9/deployed" });
            if (end === "stop") platform.repo.requestCancel(job.id);
            else expect(platform.repo.failQueuedJob(job.id, "The owner's runner was offline.")).toBe(true);
            await schedules.flush();
            expect({ end, state: triggers.store.getRun(job.id)?.callbackState }).toMatchObject({ end, state: expect.stringMatching(/^(sent|failed)$/) });
        }
    });
});

describe("a findings verification does not hold a runbook's project (runs-5)", () => {
    it("a runbook starts while a verification job waits", async () => {
        const verify = await newJob({ mode: "verify" });
        const made = await server.inject({ method: "POST", url: `/api/projects/${verify.projectId}/runbooks`, headers: { "x-api-key": API_KEY, "content-type": "application/json" }, payload: JSON.stringify({ version: 1, name: "Release gate", steps: [{ id: "w", type: "wait", seconds: 1 }] }) });
        expect(made.statusCode, made.body).toBe(201);
        const rb = getRunbookServices(platform, { pollMs: 50 });
        const run = await rb.start(made.json().id, { kind: "manual" });
        expect(run.status).toBe("running");
        await rb.stop();
    });
});

describe("a failure while the job's AI is made (runs-7)", () => {
    it("ends the job on its first attempt with that reason", async () => {
        const job = await newJob();
        const ended = await claimAndRun(job.id, {
            makeLlm: () => {
                throw new Error("The AI settings could not be read.");
            },
        });
        expect(ended).toMatchObject({ status: "FAILED", error: "The AI settings could not be read.", attempts: 1 });
    });
});

describe("a stopped run (runs-8)", () => {
    it("writes its stop summary before its final status", async () => {
        const job = await newJob();
        // The newest event when the job's status turned final: a live view reads nothing after it (stream/core.ts).
        let lastAtFinal: number | undefined;
        const setJobStatus = platform.repo.setJobStatus.bind(platform.repo);
        platform.repo.setJobStatus = (id, status, error) => {
            if (id === job.id && lastAtFinal === undefined && ["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(status)) lastAtFinal = platform.db.get<{ m: number }>("SELECT MAX(id) AS m FROM agent_events WHERE job_id = ?", id)!.m;
            setJobStatus(id, status, error);
        };
        plan.mode = "stop";
        try {
            const ended = await claimAndRun(job.id);
            expect(ended).toMatchObject({ status: "FAILED", error: "Cancelled" });
        } finally {
            plan.mode = "ok";
            platform.repo.setJobStatus = setJobStatus;
        }
        const summary = platform.db.get<{ id: number }>("SELECT id FROM agent_events WHERE job_id = ? AND kind = 'cancel_summary'", job.id);
        expect(summary).toBeDefined();
        expect(summary!.id).toBeLessThanOrEqual(lastAtFinal!);
    });
});

describe("the time limit across a graceful restart (runs-10)", () => {
    it("a job handed over keeps counting from when it first started; one that was not starts its limit now", async () => {
        plan.mode = "wait";
        try {
            for (const handedOver of [true, false]) {
                const job = await newJob();
                // It first started 121 minutes ago (the limit is 120).
                platform.db.run("UPDATE generation_jobs SET started_at = ? WHERE id = ?", new Date(Date.now() - 121 * 60_000).toISOString(), job.id);
                if (handedOver) platform.repo.addEvent(job.id, { stage: "orchestration", kind: "job_handed_over", level: "warn", message: "The platform is restarting." });
                const ended = await claimAndRun(job.id);
                expect({ handedOver, status: ended.status, error: ended.error }).toEqual(handedOver ? { handedOver, status: "FAILED", error: jobOverTime(120) } : { handedOver, status: "COMPLETED", error: null });
            }
        } finally {
            plan.mode = "ok";
        }
    });
});

describe("a failed read before the run starts", () => {
    it("leaves no lease renewal running, so the job is not held forever", async () => {
        const job = await newJob();
        const get = platform.repo.db.get.bind(platform.repo.db);
        platform.repo.db.get = ((sql: string, ...p: never[]) => {
            if (sql.includes("job_handed_over")) throw new Error("database is locked");
            return get(sql, ...p);
        }) as typeof get;
        // The 5-second lease tickers started during the run and not stopped again.
        const running = new Set<ReturnType<typeof setInterval>>();
        const [realSet, realClear] = [globalThis.setInterval, globalThis.clearInterval];
        const set = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
            const h = realSet(fn, ms);
            if (ms === 5_000) running.add(h);
            return h;
        }) as never);
        const clear = vi.spyOn(globalThis, "clearInterval").mockImplementation(((h: ReturnType<typeof setInterval>) => (running.delete(h), realClear(h))) as never);
        try {
            await claimAndRun(job.id).catch(() => undefined);
            expect(running.size).toBe(0);
        } finally {
            for (const h of running) realClear(h);
            set.mockRestore();
            clear.mockRestore();
            platform.repo.db.get = get;
        }
    });
});

describe("two workers give up the same lost job", () => {
    it("the finished-job hook runs once", async () => {
        const job = await newJob();
        platform.db.run("UPDATE generation_jobs SET status = 'GENERATING', attempts = 3, lease_owner = 'w-lost', lease_until = 1 WHERE id = ?", job.id);
        const repo = platform.repo;
        const [hook, before] = [repo.onJobEnded, repo.beforeRequeue];
        const ended: string[] = [];
        let inner = false;
        repo.onJobEnded = (id) => void ended.push(id);
        // The other worker read the same stale row and gives it up between this one's read and its write.
        repo.beforeRequeue = () => {
            if (inner) return;
            inner = true;
            repo.reclaimStaleJobs();
        };
        try {
            repo.reclaimStaleJobs();
        } finally {
            repo.onJobEnded = hook;
            repo.beforeRequeue = before;
        }
        expect(ended.filter((id) => id === job.id)).toEqual([job.id]);
        expect(repo.getJob(job.id)).toMatchObject({ status: "FAILED" });
    });
});

describe("a job stopped before its worker was lost (reliability r6)", () => {
    it("ends as cancelled when it is reclaimed, and is not put back in the queue", async () => {
        const job = await newJob();
        // The worker died; the person pressed Stop meanwhile, which only marks a running job (repo.ts requestCancel).
        platform.db.run("UPDATE generation_jobs SET status = 'GENERATING', attempts = 1, lease_owner = 'w-lost', lease_until = 1 WHERE id = ?", job.id);
        platform.repo.requestCancel(job.id);
        const ended: string[] = [];
        const hook = platform.repo.onJobEnded;
        platform.repo.onJobEnded = (id) => void ended.push(id);
        try {
            platform.repo.reclaimStaleJobs();
        } finally {
            platform.repo.onJobEnded = hook;
        }
        expect(platform.repo.getJob(job.id)).toMatchObject({ status: "FAILED", error: "Cancelled" });
        expect(ended).toContain(job.id);
    });
});

describe("two workers find the same lost job (reliability r6)", () => {
    it("the one that comes second leaves alone the attempt the other has already started again", async () => {
        const job = await newJob();
        platform.db.run("UPDATE generation_jobs SET status = 'GENERATING', attempts = 1, lease_owner = 'w-lost', lease_until = 1 WHERE id = ?", job.id);
        const repo = platform.repo;
        const before = repo.beforeRequeue;
        let inner = false;
        let made = "";
        // Between this worker's read and its write, the other worker re-queues the job, claims it and its new attempt saves a test.
        repo.beforeRequeue = () => {
            if (inner) return;
            inner = true;
            repo.reclaimStaleJobs();
            platform.db.run("UPDATE generation_jobs SET status = 'FAILED' WHERE status = 'QUEUED' AND id <> ?", job.id);
            expect(repo.claimNextJob(60_000, "w-other")?.id).toBe(job.id);
            const suiteId = repo.getOrCreateSuite(job.projectId, "Web", "web");
            made = repo.insertTest({ projectId: job.projectId, suiteId, jobId: job.id, spec: { testId: "WEB-001", title: "Home", kind: "web", type: "ui", priority: "high", steps: [] } as never, framework: "playwright" as never, validationStatus: "PENDING" });
        };
        try {
            repo.reclaimStaleJobs();
        } finally {
            repo.beforeRequeue = before;
        }
        expect(repo.getJob(job.id)?.status).toBe("DISCOVERING");
        expect(repo.ownsJob(job.id, "w-other")).toBe(true);
        expect(repo.getTest(made)).toBeDefined();
    });
});
