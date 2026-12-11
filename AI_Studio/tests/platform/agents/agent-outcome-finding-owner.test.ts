/**
 * Every confirmed finding of a project appears in exactly one agent's outcome (report quality RQ-F gap 1): no confirmed finding falls
 * between agents, and none is reported twice. The case that fell between: a check a test's writing made from what the API did (meta
 * security "functional", e.g. "GET /api/profile returns no password"), which the API outcome left out and the Security outcome did not read.
 *
 * Browser-free: node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/agents/agent-outcome-finding-owner.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { jobBelongsTo } from "../../../src/platform/testing-agents/workspace.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { testingAgentsOf } from "../../../src/platform/testing-agents/routes.js";
import type { AgentId } from "../../../src/platform/testing-agents/agents.js";

let platform: Platform;
let dir = "";
let pid = "";
let securityRunId = "";
let laterFinding = "";
const confirmed: Record<string, string> = {};

const api = (testId: string, title: string, p: string) =>
    TestSpecSchema.parse({
        testId,
        title,
        kind: "api",
        type: "security",
        priority: "high",
        steps: [{ action: "request", method: "GET", path: p, description: `Request ${p}` }, { action: "assertResponse", check: "status", expected: 200, description: "Answers 200" }],
        expectedResults: [`${title}.`],
    });
const failed = (error: string): ScriptRun => ({ testId: "x", status: "failed", durationMs: 10, failedStepIndex: 1, steps: [{ index: 1, title: "check", status: "failed", error }], artifacts: [], responses: [] }) as unknown as ScriptRun;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-finding-owner-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "finding-owner-secret-0123456789ab" } as never));
    const repo = platform.repo;
    pid = repo.createProject({ name: "Owner shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["api", "security", "ux"] as never, "test");
    const appId = repo.createApplication(pid, "http://127.0.0.1:6534", { ...DEFAULT_JOB_OPTIONS });
    const suite = repo.getOrCreateSuite(pid, "General", "general");
    const apiRun = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "api" } as never)).id;
    const securityRun = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "security" } as never)).id;
    // An older run that names no agent: it counts for the API and the Security agent alike.
    const legacy = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS })).id;
    for (const j of [apiRun, securityRun, legacy]) repo.setJobStatus(j, "COMPLETED");

    const store = new CandidateFindingStore(platform.sql);
    const add = async (name: string, jobId: string, s: ReturnType<typeof api>, meta: Record<string, unknown>) => {
        const testId = repo.insertTest({ projectId: pid, suiteId: suite, jobId, spec: s, framework: "playwright-api", validationStatus: "NEEDS_REVIEW", meta });
        repo.updateTest(testId, { reason: "Expected 200, got 500" });
        const f = (await store.upsert({ projectId: pid, jobId, testId, finding: executionFinding({ id: testId, title: s.title, spec: s }, failed("Expected 200, got 500")) })).finding;
        await store.transition(pid, f.id, { to: "verification_pending", by: "engine" });
        const attempt = { outcome: "failed", failedStep: 2, check: "status", error: "Expected 200, got 500" };
        await store.transition(pid, f.id, { to: "reproduced", by: "engine", set: { severity: "high", attempts: [attempt, attempt, attempt] } });
        await store.transition(pid, f.id, { to: "confirmed", by: "person", reason: "Seen it." });
        confirmed[name] = f.id;
    };
    await add("api endpoint test", apiRun, api("API-001", "GET /api/orders: succeeds", "/api/orders"), { endpoint: "GET /api/orders" });
    await add("functional check made in an API run", apiRun, api("API-002", "Sign-in is limited after 5 tries", "/api/login"), { security: "functional" });
    await add("functional check made in an older run", legacy, api("API-003", "GET /api/profile returns no password", "/api/profile"), { security: "functional" });
    await add("security header check", securityRun, api("API-004", "Browser security headers are set (/)", "/"), { security: true });
    // A newer finding on the same check, seen by another run: one run's outcome keeps the finding that run saw (report quality RQ-B #5).
    securityRunId = securityRun;
    const header = repo.listTests(pid, { jobId: securityRun })[0]!;
    // A check of that run whose only finding another run saw: that run's outcome shows no finding on it.
    const other = repo.insertTest({ projectId: pid, suiteId: suite, jobId: securityRun, spec: api("API-005", "Session cookies are protected (/)", "/"), framework: "playwright-api", validationStatus: "NEEDS_REVIEW", meta: { security: true } });
    await store.upsert({ projectId: pid, jobId: legacy, testId: other, finding: { ...executionFinding({ id: other, title: "Session cookies are protected (/)", spec: api("API-005", "Session cookies are protected (/)", "/") }, failed("Security check failed: 1 cookie")), fingerprint: "e".repeat(64) } });
    laterFinding = (await store.upsert({ projectId: pid, jobId: legacy, testId: header.id, finding: { ...executionFinding({ id: header.id, title: header.title, spec: header.spec }, failed("Security check failed: the CSP header is weak")), fingerprint: "f".repeat(64) } })).finding.id;
}, 60_000);

afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("confirmed findings and their agent", () => {
    it("one run's Security outcome shows the finding that run saw, not a newer one of another run", async () => {
        const runs = platform.repo.listJobs(pid).filter((j) => jobBelongsTo(j, "security"));
        const o = await AGENT_OUTCOMES.security!.runOutcome({ p: platform, projectId: pid, agentId: "security", runs, appModel: async () => undefined }, securityRunId);
        expect(laterFinding).not.toBe(confirmed["security header check"]);
        expect(o.checks.find((c: any) => c.testKey === "API-004").finding.id).toBe(confirmed["security header check"]);
        expect(o.checks.find((c: any) => c.testKey === "API-005").finding).toBeNull();
    });

    it("each confirmed finding appears in exactly one agent's outcome", async () => {
        const jobs = platform.repo.listJobs(pid);
        const seen: Record<string, AgentId[]> = {};
        for (const [agentId, m] of Object.entries(AGENT_OUTCOMES) as Array<[AgentId, (typeof AGENT_OUTCOMES)[AgentId]]>) {
            if (!m) continue;
            const runs = jobs.filter((j) => jobBelongsTo(j, agentId));
            if (!runs.length) continue;
            const text = JSON.stringify(await m.outcome({ p: platform, projectId: pid, agentId, runs, appModel: async () => undefined }));
            for (const [name, id] of Object.entries(confirmed)) if (text.includes(id)) (seen[name] ??= []).push(agentId);
        }
        expect(seen).toEqual({
            "api endpoint test": ["api"],
            "functional check made in an API run": ["api"],
            "functional check made in an older run": ["security"],
            "security header check": ["security"],
        });
    });
});
