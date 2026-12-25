/**
 * Round 8 (reliability): a run waiting behind its owner's busy runner gets its own time limit from when the runner takes it, as the run's
 * "busy" note says, and the queue's own limit (12 hours behind a busy runner) holds. Before, the executor counted its 4-hour limit from when
 * the task was sent, so a run that waited 4 hours for the runner was ended as "The runner did not finish in time" without ever starting.
 * Also: a schedule's run re-queued at a restart while its owner's runner is off waited for that runner for good (the dispatch worker skips
 * it), holding the project's one active job; now it gets the queue limit once no task of it is left on the runner, and a result the runner
 * stored meanwhile is collected without waiting for the runner.
 * A real platform on a temp database with a fake clock; no runner process, no browser, no network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { ScriptRun } from "../../../src/engine/frameworks/types.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { AgentService } from "../../../src/platform/runners/agent-services.js";
import { OPEN_OWNER_ID } from "../../../src/platform/runners/agent-store.js";
import { defaultCaps, passedRun } from "../../fixtures/fake-agent.js";

let platform: Platform;
let dir: string;
let now = 1_900_000_000_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3_600_000;

beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r8-wait-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "r8-runner-wait-secret-key-0123456789" }));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("a run waiting behind its owner's busy runner", () => {
    it("is not ended as too slow while it waits, and gets its time limit once the runner takes it", async () => {
        const svc = new AgentService(platform, { clock: () => now, limits: { watchMs: 20, leaseSeconds: 60 } });
        const { repo } = platform;
        const projectId = String(repo.createProject({ name: "Busy runner" }).id);
        const appId = repo.createApplication(projectId, "http://127.0.0.1:9/", {});
        const startedBy = { kind: "open", id: null };
        // The open server's own runner, one slot.
        const token = svc.store.createPersonalToken({ ownerId: OPEN_OWNER_ID, label: "pc", createdBy: "test" }).record;
        const agent = svc.store.upsertAgent(token, { name: "pc", version: "1.0.0", capabilities: defaultCaps(), concurrency: 1 });
        // Another run of the same person holds the runner.
        const other = await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [], startedBy });
        const busyTask = randomUUID();
        svc.store.enqueue({ id: busyTask, projectId, jobId: other.id, adapterId: "playwright-api", payloadEnc: svc.encrypt({}), files: [], ownerId: OPEN_OWNER_ID });
        expect(svc.store.claimFor(busyTask, { id: agent.id, tokenId: token.id }, 60_000)).toBeTruthy();

        const job = await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [], startedBy });
        const abort = new AbortController();
        const scripts = [{ testId: "API-001", filename: "API-001.spec.ts", content: "test('a', async () => {});" }];
        let outcome: { runs?: ScriptRun[]; error?: string } | undefined;
        void svc
            .executorFor({ projectId, jobId: job.id })
            .execute("playwright-api", { scratchDir: path.join(dir, "scratch"), scripts }, { run: { baseUrl: "http://127.0.0.1:9/", headless: true } }, { workers: 1, signal: abort.signal })
            .then((runs) => (outcome = { runs }), (e: Error) => (outcome = { error: e.message }));
        const taskOf = () => svc.store.tasksOfJob(job.id)[0];
        for (let i = 0; i < 200 && !taskOf(); i++) await sleep(10);
        expect(taskOf()?.status).toBe("queued");

        // Five hours pass, ten minutes at a time: the runner stays online and busy with the other run.
        const pass = async (ms: number) => {
            for (let left = ms; left > 0 && !outcome; left -= 10 * 60_000) {
                now += Math.min(left, 10 * 60_000);
                svc.store.touchAgent(agent.id);
                svc.store.heartbeat(busyTask, agent.id, 60_000, {});
                if (taskOf()?.status === "running") svc.store.heartbeat(taskOf()!.id, agent.id, 60_000, {});
                await sleep(60);
            }
        };
        await pass(5 * HOUR);
        expect(outcome).toBeUndefined();
        expect(taskOf()?.status).toBe("queued");

        // The other run ends; the runner takes this one and runs it for three hours, within its four-hour limit.
        expect(svc.store.finish(busyTask, agent.id, { status: "done", resultEnc: svc.encrypt({ ok: true, runs: [] }) })).toBe(true);
        expect(svc.store.claimFor(taskOf()!.id, { id: agent.id, tokenId: token.id }, 60_000)).toBeTruthy();
        await pass(3 * HOUR);
        expect(outcome).toBeUndefined();
        expect(taskOf()?.status).toBe("running");

        expect(svc.store.finish(taskOf()!.id, agent.id, { status: "done", resultEnc: svc.encrypt({ ok: true, runs: [passedRun("API-001")] }) })).toBe(true);
        for (let i = 0; i < 200 && !outcome; i++) await sleep(10);
        expect(outcome?.error).toBeUndefined();
        expect(outcome?.runs?.map((r) => [r.testId, r.status])).toEqual([["API-001", "passed"]]);
        abort.abort();
    }, 30_000);

    it("is still ended when the runner runs it past the limit", async () => {
        const svc = new AgentService(platform, { clock: () => now, limits: { watchMs: 20, leaseSeconds: 60 } });
        const { repo } = platform;
        const projectId = String(repo.createProject({ name: "Slow runner" }).id);
        const appId = repo.createApplication(projectId, "http://127.0.0.1:9/", {});
        const token = svc.store.createPersonalToken({ ownerId: OPEN_OWNER_ID, label: "pc2", createdBy: "test" }).record;
        const agent = svc.store.upsertAgent(token, { name: "pc2", version: "1.0.0", capabilities: defaultCaps(), concurrency: 1 });
        const job = await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [], startedBy: { kind: "open", id: null } });
        let error: string | undefined;
        void svc
            .executorFor({ projectId, jobId: job.id })
            .execute("playwright-api", { scratchDir: path.join(dir, "scratch"), scripts: [{ testId: "API-002", filename: "API-002.spec.ts", content: "test('b', async () => {});" }] }, { run: { baseUrl: "http://127.0.0.1:9/", headless: true } }, { workers: 1 })
            .catch((e: Error) => (error = e.message));
        const taskOf = () => svc.store.tasksOfJob(job.id)[0];
        for (let i = 0; i < 200 && !taskOf(); i++) await sleep(10);
        expect(svc.store.claimFor(taskOf()!.id, { id: agent.id, tokenId: token.id }, 60_000)).toBeTruthy();
        for (let h = 0; h < 50 && !error; h++) {
            now += 10 * 60_000;
            svc.store.touchAgent(agent.id);
            svc.store.heartbeat(taskOf()!.id, agent.id, 60_000, {});
            await sleep(60);
        }
        expect(error).toBe("The runner did not finish in time.");
    }, 30_000);
});

describe("a schedule's run re-queued while its owner's runner is off", () => {
    const setup = async (name: string) => {
        const svc = new AgentService(platform, { clock: () => Date.now() });
        const { repo } = platform;
        const projectId = String(repo.createProject({ name }).id);
        const appId = repo.createApplication(projectId, "http://127.0.0.1:9/", {});
        const created = await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [], runOn: "agent", startedBy: { kind: "schedule", id: "nightly", ownerId: "person-away" } });
        // Claimed by the old process, handed over at its restart, re-queued by the new one; then 40 minutes pass with the runner off.
        platform.db.run("UPDATE generation_jobs SET status = 'FAILED' WHERE status = 'QUEUED' AND id <> ?", created.id);
        expect(repo.claimNextJob(60_000, "old-process")?.id).toBe(created.id);
        expect(repo.handOverJob(created.id, "old-process")).toBe(true);
        repo.reclaimStaleJobs();
        expect(repo.getJob(created.id)!.status).toBe("QUEUED");
        platform.db.run("UPDATE generation_jobs SET updated_at = ? WHERE id = ?", new Date(Date.now() - 40 * 60_000).toISOString(), created.id);
        // One task of the job; `testId` makes it a batch of its own (another script than the other batches).
        const task = (status: "queued" | "done" | "failed", testId?: string) => {
            const id = randomUUID();
            const offer = testId ? { adapterId: "playwright-api", scripts: [{ testId, filename: `${testId}.spec.ts`, content: `test('${testId}', async () => {});` }] } : {};
            svc.store.enqueue({ id, projectId, jobId: created.id, adapterId: "playwright-api", payloadEnc: svc.encrypt(offer), files: [], ownerId: "person-away" });
            if (status === "done") platform.db.run("UPDATE agent_tasks SET status = 'done', result_enc = ?, finished_ms = ? WHERE id = ?", svc.encrypt({ ok: true, runs: [] }), Date.now(), id);
            if (status === "failed") platform.db.run("UPDATE agent_tasks SET status = 'failed', finished_ms = ? WHERE id = ?", Date.now(), id);
        };
        return { svc, job: created, task };
    };

    it("is ended with the runner sentence once nothing of it is left on the runner", async () => {
        const { svc, job } = await setup("Requeued, nothing left");
        expect(svc.jobsWaitingForRunner()).not.toContain(job.id);
        const after = platform.repo.getJob(job.id)!;
        expect(after.status).toBe("FAILED");
        expect(after.error).toBe(svc.noRunnerSentence(job.id));
    });

    it("keeps waiting while a task of it may still run on that runner", async () => {
        const { svc, job, task } = await setup("Requeued, task left");
        task("queued");
        expect(svc.jobsWaitingForRunner()).toContain(job.id);
        expect(platform.repo.getJob(job.id)!.status).toBe("QUEUED");
        platform.repo.setJobStatus(job.id, "FAILED", "test over");
    });

    it("is taken up at once when the runner left a finished result to collect", async () => {
        const { svc, job, task } = await setup("Requeued, result left");
        task("done");
        expect(svc.jobsWaitingForRunner()).not.toContain(job.id);
        expect(platform.repo.getJob(job.id)!.status).toBe("QUEUED");
        platform.repo.setJobStatus(job.id, "FAILED", "test over");
    });

    it("is taken up at once only when every batch it sent has a stored result", async () => {
        // Batch 1 finished, batch 2 still queued on the runner that is off: it keeps waiting for that runner.
        const queued = await setup("Requeued, batch 2 queued");
        queued.task("done", "API-001");
        queued.task("queued", "API-002");
        expect(queued.svc.jobsWaitingForRunner()).toContain(queued.job.id);
        expect(platform.repo.getJob(queued.job.id)!.status).toBe("QUEUED");
        platform.repo.setJobStatus(queued.job.id, "FAILED", "test over");

        // Batch 2 failed without a result: it needs the runner again, nothing of it is left there, so the queue limit ends it.
        const failed = await setup("Requeued, batch 2 failed");
        failed.task("done", "API-001");
        failed.task("failed", "API-002");
        expect(failed.svc.jobsWaitingForRunner()).not.toContain(failed.job.id);
        expect(platform.repo.getJob(failed.job.id)!.status).toBe("FAILED");
        expect(platform.repo.getJob(failed.job.id)!.error).toBe(failed.svc.noRunnerSentence(failed.job.id));

        // Both batches finished (batch 2 on its second try): taken up now, no runner needed.
        const done = await setup("Requeued, both batches done");
        done.task("done", "API-001");
        done.task("failed", "API-002");
        done.task("done", "API-002");
        expect(done.svc.jobsWaitingForRunner()).not.toContain(done.job.id);
        expect(platform.repo.getJob(done.job.id)!.status).toBe("QUEUED");
        platform.repo.setJobStatus(done.job.id, "FAILED", "test over");
    });
});
