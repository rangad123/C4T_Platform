/**
 * Precision from people's verdicts (src/eval/precision.ts), as Settings, Quality reads it through GET /api/eval/runs: per agent and per
 * model, each finding counted once by the latest move a person made, and a verdict taken back by reopening not counted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { TestSpecSchema } from "../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../src/engine/validation/runner.js";
import { bootstrap, type Platform } from "../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../src/platform/findings/candidate-finding-store.js";
import { executionFinding } from "../../src/platform/findings/adapters.js";
import { DEFAULT_JOB_OPTIONS } from "../../src/platform/repo.js";
import { buildServer } from "../../src/platform/server.js";

const KEY = "eval-precision-key-7c1d";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";

const spec = TestSpecSchema.parse({ testId: "API-001", title: "GET /api/orders", kind: "api", type: "security", priority: "high", steps: [{ action: "request", method: "GET", path: "/api/orders", description: "Request" }], expectedResults: ["Answers"] });
const failed = { testId: "x", status: "failed", durationMs: 10, failedStepIndex: 1, steps: [{ index: 1, title: "check", status: "failed", error: "Expected 200, got 500" }], artifacts: [], responses: [] } as unknown as ScriptRun;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-eval-precision-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "eval-precision-secret-0123456789" } as never));
    app = await buildServer(platform);
    const repo = platform.repo;
    const pid = repo.createProject({ name: "Precision shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
    const appId = repo.createApplication(pid, "http://127.0.0.1:6535", { ...DEFAULT_JOB_OPTIONS });
    const job = async (agentId?: string) => (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, ...(agentId ? { agentId } : {}) } as never)).id as string;
    const a11y = await job("accessibility");
    const security = await job("security");
    const older = await job();
    const usage = (jobId: string, model: string, calls: number) =>
        platform.db.run("INSERT INTO ai_usage (job_id, project_id, purpose, model, day, calls) VALUES (?,?,?,?,?,?)", jobId, pid, "planning", model, "2026-12-01", calls);
    usage(a11y, "model-a", 5);
    usage(a11y, "model-b", 2);
    usage(security, "model-b", 3);

    const store = new CandidateFindingStore(platform.sql);
    let n = 0;
    const finding = async (jobId: string, ...moves: Array<[string, "person" | "engine"]>) => {
        const f = (await store.upsert({ projectId: pid, jobId, finding: { ...executionFinding({ id: "t", title: spec.title, spec }, failed), fingerprint: String(++n).padStart(64, "0") } })).finding;
        for (const [to, by] of moves) await store.transition(pid, f.id, { to: to as never, by, reason: "Checked." });
    };
    await finding(a11y, ["needs_manual_review", "person"], ["confirmed", "person"]);
    await finding(a11y, ["not_a_bug", "person"]);
    // Reopened after "Not a bug": the person took the verdict back.
    await finding(a11y, ["not_a_bug", "person"], ["candidate", "person"]);
    // No person looked at it.
    await finding(a11y, ["needs_manual_review", "engine"]);
    await finding(security, ["not_a_bug", "person"]);
    await finding(older, ["needs_manual_review", "person"], ["confirmed", "person"], ["accepted_risk", "person"]);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("precision from people's verdicts", () => {
    it("is given per agent and per model with the evaluation runs", async () => {
        const r = await app.inject({ method: "GET", url: "/api/eval/runs", headers: { "x-api-key": KEY } });
        expect(r.statusCode).toBe(200);
        const { precision } = JSON.parse(r.body);
        expect(precision.byAgent).toEqual([
            { key: "accessibility", label: "Accessibility Testing Agent", kept: 1, notABug: 1, precision: 0.5 },
            { key: "", label: "Runs that named no agent", kept: 1, notABug: 0, precision: 1 },
            { key: "security", label: "Security Testing Agent", kept: 0, notABug: 1, precision: 0 },
        ]);
        expect(precision.byModel).toEqual([
            { key: "model-a", label: "model-a", kept: 1, notABug: 1, precision: 0.5 },
            { key: "model-b", label: "model-b", kept: 0, notABug: 1, precision: 0 },
            { key: "", label: "No AI call recorded", kept: 1, notABug: 0, precision: 1 },
        ]);
    });
});
