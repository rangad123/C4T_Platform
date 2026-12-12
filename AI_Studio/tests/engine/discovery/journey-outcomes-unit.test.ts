/**
 * Sheet row 34.6: a job names the planned user journeys that became no test script, each with its reason, in progress_json.journeys
 * ({ total, failed: [{ scenarioId, title, reason }] }, the shape the run view reads), and one failing journey does not stop the others.
 * When every journey failed, the job's error says so in one sentence instead of "No tests could be generated for this application".
 * The engine is a stand-in that emits what orchestrator.ts emits for 14 planned journeys; the job runs through runJob.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const plan = vi.hoisted(() => ({ fail: [] as number[] }));
vi.mock("../../../src/engine/orchestrator.js", async (orig) => ({
    ...(await orig<object>()),
    runGeneration: async (ctx: { emit(e: unknown): void }) => {
        const scenarios = Array.from({ length: 14 }, (_, i) => ({ scenarioId: `S-${i + 1}`, title: `Journey ${i + 1}` }));
        ctx.emit({ stage: "generation", kind: "scenarios_queued", message: "14 test idea(s) to write", data: { scenarios } });
        for (const i of plan.fail) {
            const s = scenarios[i]!;
            ctx.emit({ stage: "generation", kind: "scenario_failed", level: "error", message: `${s.scenarioId}: boom`, data: { scenarioId: s.scenarioId, title: s.title, reason: `The page /p${i} did not load in 30 s.\n    at stack line` } });
        }
        const made = 14 - plan.fail.length;
        return { model: null, testsGenerated: made, testsValidated: made, testsFailedValidation: 0, testsNeedingReview: 0, errors: plan.fail.map((i) => `Authoring "Journey ${i + 1}": boom`) };
    },
}));
vi.mock("../../../src/platform/preflight/service.js", async (orig) => ({
    ...(await orig<object>()),
    preflightForJob: async () => ({ version: 1, agentId: null, mode: "generate", checkedAt: new Date().toISOString(), durationMs: 0, where: "server", items: [], readiness: "ready", reducedCoverage: [] }),
}));

const { loadConfig } = await import("../../../src/config.js");
const { bootstrap } = await import("../../../src/platform/bootstrap.js");
const { runJob } = await import("../../../src/platform/runs/job-runner.js");
const { DEFAULT_JOB_OPTIONS } = await import("../../../src/platform/repo.js");
const { journeyOutcomes } = await import("../../../src/platform/runs/journey-outcomes.js");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-journeys-"));
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
const platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "journey-outcomes-secret-key-0123456789" }));
afterAll(() => {
    platform.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

let n = 0;
async function runWith(fail: number[]) {
    plan.fail = fail;
    const owner = platform.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
    const at = new Date().toISOString();
    const pid = `pj-${++n}`;
    platform.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", pid, owner, "Journeys", at, at);
    const app = platform.repo.createApplication(pid, "https://shop.test", {});
    await platform.repo.createJob(pid, app, { ...DEFAULT_JOB_OPTIONS, mode: "generate", startedBy: { kind: "key" } } as never);
    const job = platform.repo.claimNextJob(60_000, "w-journeys")!;
    await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm }, job, "w-journeys");
    return platform.repo.getJob(job.id)!;
}

describe("the journeys a job planned", () => {
    it("some failed: the others' scripts stand, the failed ones are named with one plain sentence each", async () => {
        const job = await runWith([2, 9]);
        expect(job.status).toBe("PARTIALLY_COMPLETED");
        expect((job.progress as Record<string, unknown>).journeys).toEqual({
            total: 14,
            failed: [
                { scenarioId: "S-3", title: "Journey 3", reason: "The page /p2 did not load in 30 s." },
                { scenarioId: "S-10", title: "Journey 10", reason: "The page /p9 did not load in 30 s." },
            ],
        });
        // What was there is kept beside it.
        expect((job.progress as Record<string, unknown>).generation).toBeDefined();
    });

    it("all failed: the job says so with the count and the first reason", async () => {
        const job = await runWith(Array.from({ length: 14 }, (_, i) => i));
        expect(job.status).toBe("FAILED");
        expect(job.error).toBe("None of the 14 user journeys could be turned into a test script: The page /p0 did not load in 30 s.");
        expect(((job.progress as Record<string, unknown>).journeys as { failed: unknown[] }).failed).toHaveLength(14);
    });

    it("a retry after a crash plans again: only the latest attempt's failures count, and only journeys of its plan", async () => {
        const owner = platform.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
        const at = new Date().toISOString();
        platform.db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", "pj-retry", owner, "Journeys", at, at);
        const job = await platform.repo.createJob("pj-retry", platform.repo.createApplication("pj-retry", "https://shop.test", {}), { ...DEFAULT_JOB_OPTIONS, mode: "generate", startedBy: { kind: "key" } } as never);
        const queued = { stage: "generation" as const, kind: "scenarios_queued", message: "2 test idea(s) to write", data: { scenarios: [{ scenarioId: "S-1", title: "One" }, { scenarioId: "S-2", title: "Two" }] } };
        const failed = (id: string) => ({ stage: "generation" as const, kind: "scenario_failed", level: "error" as const, message: `${id}: boom`, data: { scenarioId: id, reason: "Boom." } });
        // Attempt 1 fails S-2 (and an id outside any plan), then its worker dies; attempt 2 plans again and writes both.
        for (const e of [queued, failed("S-2"), failed("S-9"), queued]) platform.repo.addEvent(job.id, e);
        expect(journeyOutcomes(platform.repo, job.id, (t) => t)).toEqual({ total: 2, failed: [] });
        // A failure of the latest attempt counts; one naming a journey outside its plan does not.
        for (const e of [failed("S-1"), failed("S-7")]) platform.repo.addEvent(job.id, e);
        expect(journeyOutcomes(platform.repo, job.id, (t) => t)).toEqual({ total: 2, failed: [{ scenarioId: "S-1", title: "One", reason: "Boom." }] });
    });
});
