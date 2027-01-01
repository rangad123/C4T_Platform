/**
 * A failure a person marked "not a bug" counts as passed, with their reason, everywhere a pipeline reads a run: the JUnit file,
 * `ai-test` (its exit code and its own files), the deploy trigger's answer and a run sequence's step. The project report uses the same
 * rule. A later failure at another check is a new problem and fails again, also before its own finding is written. Real repo, routes and
 * renderers, no browser and no AI. The pull request check: tests/engine/impact/code-host-webhook.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localClient } from "../../../src/cli/client.js";
import { collectTests, evaluateGate, REPORT_SCHEMA_VERSION, summarize, type CiReport } from "../../../src/cli/model.js";
import { renderConsole, renderHtml, renderJunit, renderMarkdown } from "../../../src/cli/render.js";
import { loadConfig } from "../../../src/config.js";
import { defaultFramework } from "../../../src/engine/generators/index.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { outcomeOfJob } from "../../../src/platform/automation/runbook-runner.js";
import { getTriggerServices } from "../../../src/platform/automation/trigger-services.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { gatherReport } from "../../../src/platform/reports/project-report.js";
import { buildServer } from "../../../src/platform/server.js";

const REASON = "The sandbox rounds totals <down>; agreed with the shop's team.";
let dataDir: string;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-not-a-bug-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "not-a-bug-secret-key-0123456789" }));
    server = await buildServer(platform);
}, 30_000);

afterAll(async () => {
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const orderSpec = TestSpecSchema.parse({
    testId: "API-001",
    title: "The order total is right",
    kind: "api",
    category: "API",
    steps: [
        { action: "request", method: "GET", path: "/api/order" },
        { action: "assertResponse", check: "status", expected: 200 },
        { action: "assertResponse", check: "bodyContains", expected: "total" },
    ],
});
const ERROR = "Expected: 200\nReceived: 404";
/** One step that reports all it finds, a line each, as an accessibility audit does. */
const headersSpec = TestSpecSchema.parse({
    testId: "API-001",
    title: "The server sends the security headers",
    kind: "api",
    type: "security",
    category: "API",
    steps: [
        { action: "request", method: "GET", path: "/" },
        { action: "assertResponse", check: "securityHeaders" },
    ],
});
const headersError = (...problems: string[]) => [`Security check failed: ${problems.length} header(s)`, ...problems.map((p) => `- [low] ${p}`)].join("\n");

/** A project with one test, and the ways its state moves: a finished run (minutes from now), its finding, and a person's answer. */
function project(name: string, spec = orderSpec) {
    const { repo } = platform;
    const pid = repo.createProject({ name }).id as string;
    const appId = repo.createApplication(pid, "http://127.0.0.1:5590", { ...DEFAULT_JOB_OPTIONS });
    const framework = defaultFramework("api");
    const testId = repo.insertTest({ projectId: pid, suiteId: repo.getOrCreateSuite(pid, "API", "api"), jobId: null, spec, framework, validationStatus: "PENDING" });
    const scriptId = repo.addScript(testId, { framework, filename: "a.spec.ts", content: "x", hash: `h-${pid}`, storagePath: `x/${pid}`, executable: true });
    const findings = new CandidateFindingStore(platform.db.sql);
    const triggers = getTriggerServices(platform).store;
    const { token, record } = triggers.create(pid, { label: "CI" });
    return {
        pid,
        token,
        testId,
        /** A run whose step `failedAt` failed. */
        async run(failedAt: number, minutes: number, error = ERROR) {
            const job = await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [testId], trigger: "deploy" });
            triggers.addRun({ jobId: job.id, tokenId: record.id });
            const steps = spec.steps.slice(0, failedAt + 1).map((s, index) => ({ index, title: `${index} ${s.action}`, status: index === failedAt ? "failed" : "passed", ...(index === failedAt ? { error } : {}) }));
            repo.addExecution({ testId, scriptId, jobId: job.id, attempt: 1, status: "failed", durationMs: 5, error, startedAt: new Date(Date.now() + minutes * 60_000).toISOString(), steps });
            repo.updateTest(testId, { validationStatus: "NEEDS_REVIEW", reason: "The application answered 404." });
            repo.updateCounters(job.id, { testsGenerated: 1, testsNeedingReview: 1 });
            repo.setJobStatus(job.id, "PARTIALLY_COMPLETED");
            return repo.getJob(job.id)!;
        },
        /** The finding the platform writes for that failure some time after the run. */
        async finding(failedAt: number, jobId: string) {
            const run = { failedStepIndex: failedAt, steps: [], error: ERROR, responses: [] } as unknown as Parameters<typeof executionFinding>[1];
            return (await findings.upsert({ projectId: pid, jobId, testId, finding: executionFinding({ spec } as Parameters<typeof executionFinding>[0], run) })).finding.id;
        },
        notABug: (id: string) => findings.transition(pid, id, { to: "not_a_bug", by: "person", actor: { label: "Tester" }, reason: REASON }),
    };
}
type Project = ReturnType<typeof project>;

/** What each reader says about the run. */
async function verdicts(s: Project, jobId: string) {
    const tests = await collectTests(localClient(server), s.pid, { files: false, jobId });
    const res = await server.inject({ method: "GET", url: `/api/projects/${s.pid}/junit` });
    return {
        junit: res.body,
        tests,
        gate: evaluateGate(tests, "low", true),
        trigger: getTriggerServices(platform).status(s.token, jobId),
        step: outcomeOfJob(platform.repo, { type: "run" }, platform.repo.getJob(jobId)!),
        report: (await gatherReport(platform.repo, platform.store, s.pid))!,
    };
}

async function expectPassed(s: Project, jobId: string) {
    const v = await verdicts(s, jobId);
    expect(v.junit).toContain('failures="0"');
    expect(v.junit).not.toContain("<failure");
    expect(v.junit).toContain("<system-out>Marked not a bug: The sandbox rounds totals &lt;down&gt;; agreed with the shop");
    expect(v.tests).toMatchObject([{ outcome: "passed", notABug: { reason: REASON } }]);
    expect(v.gate).toMatchObject({ passed: true, exitCode: 0 });
    expect(v.trigger).toMatchObject({ state: "passed", passed: true, summary: { passed: 1, needsReview: 0, passRate: 100 }, failures: [], notABug: [{ testId: "API-001", reason: REASON }] });
    expect(v.step).toMatchObject({ status: "passed", reason: "All 1 test passed (1 marked not a bug)." });
    expect(v.report.findings).toEqual([]);
    return v;
}

async function expectFailed(s: Project, jobId: string) {
    const v = await verdicts(s, jobId);
    expect(v.junit).toContain('failures="1"');
    expect(v.junit).not.toContain("not a bug");
    expect(v.tests).toMatchObject([{ outcome: "finding" }]);
    expect(v.gate).toMatchObject({ passed: false, exitCode: 1 });
    expect(v.trigger).toMatchObject({ state: "failed", passed: false, failures: [{ testId: "API-001" }] });
    expect(v.trigger).not.toHaveProperty("notABug");
    expect(v.step.status).toBe("failed");
    expect(v.report.dismissed).toBe(0);
}

describe("a failure a person marked not a bug", () => {
    it("fails until then, and passes with the reason from then on, also when the same check fails again", async () => {
        const s = project("Same check");
        const first = await s.run(1, -60);
        const id = await s.finding(1, first.id);
        await expectFailed(s, first.id);
        await s.notABug(id);
        const { tests } = await expectPassed(s, first.id);

        // ai-test's own files say it too.
        const report: CiReport = { schemaVersion: REPORT_SCHEMA_VERSION, tool: { name: "ai-test", version: "1" }, mode: "replay", generatedAt: "", target: "http://127.0.0.1:5590", project: { name: "Same check" }, durationMs: 1, summary: summarize(tests), gate: evaluateGate(tests, "low", true), tests };
        for (const text of [renderConsole(report, []), renderMarkdown(report), renderHtml(report), renderJunit(report)]) expect(text.toLowerCase()).toContain("not a bug");
        expect(renderJunit(report)).not.toContain("<failure");

        await expectPassed(s, (await s.run(1, 5)).id);
    });

    it("a later failure at another check fails, before and after its own finding is written", async () => {
        const s = project("Another check");
        const first = await s.run(1, -60);
        await s.notABug(await s.finding(1, first.id));
        const next = await s.run(2, 5);
        await expectFailed(s, next.id);
        await s.finding(2, next.id);
        await expectFailed(s, next.id);
    });

    it("a run that was going when the person decided, and ended after it, is not the run they judged", async () => {
        const s = project("Still going");
        const first = await s.run(1, -60);
        await s.notABug(await s.finding(1, first.id));
        await new Promise((r) => setTimeout(r, 5));
        await expectFailed(s, (await s.run(2, -1)).id);
    });

    it("another problem in the step that reports them all is a new problem; the same or fewer are not", async () => {
        const s = project("One step, many problems", headersSpec);
        const [hsts, frame, csp] = ["Strict-Transport-Security is missing.", "X-Frame-Options is missing.", "Content-Security-Policy is missing."];
        const first = await s.run(1, -60, headersError(hsts, frame));
        await s.notABug(await s.finding(1, first.id));
        await new Promise((r) => setTimeout(r, 5));
        await expectPassed(s, (await s.run(1, 5, headersError(hsts, frame))).id);
        await expectPassed(s, (await s.run(1, 6, headersError(frame))).id);
        await expectFailed(s, (await s.run(1, 7, headersError(frame, csp))).id);
    });

    it("a failure before the checks (the request itself) is a new problem too", async () => {
        const s = project("Request fails");
        const first = await s.run(1, -60);
        await s.notABug(await s.finding(1, first.id));
        await expectFailed(s, (await s.run(0, 5)).id);
    });
});
