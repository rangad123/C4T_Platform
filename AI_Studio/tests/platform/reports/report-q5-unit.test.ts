/**
 * Quality round 5, lane reports: what leaves the platform as a report says what the app showed without acting on it, a JUnit file is
 * always well-formed XML, the project report says when a list is cut short, and an agent's findings are not lost behind other agents'.
 * A real platform (Fastify inject, a real database, no model, no browser) for the last one; the rest are pure.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { evaluateGate, REPORT_SCHEMA_VERSION, summarize, type CiReport, type CiTest } from "../../../src/cli/model.js";
import { renderMarkdown } from "../../../src/cli/render.js";
import { findingFingerprint, type CandidateFindingInput } from "../../../src/engine/explore/finding.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CANDIDATE_FINDINGS_LIST_MAX, CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { buildJunit } from "../../../src/platform/reports/junit.js";
import type { ReleaseView } from "../../../src/platform/cases/manual-releases.js";
import { renderReleaseHtml } from "../../../src/platform/reports/release-report.js";
import { renderReportHtml, type ProjectReportData } from "../../../src/platform/reports/project-report.js";
import { seedProject, type Seed } from "../../fixtures/dashboard-seed.js";

const ci = (over: Partial<CiTest>): CiTest => ({ id: "x", testId: "WEB-001", title: "A test", suite: "General", kind: "web", type: "functional", priority: "high", outcome: "finding", validation: "NEEDS_REVIEW", severity: "high", durationMs: 1, attempts: 1, evidence: [], ...over });
const ciReport = (tests: CiTest[]): CiReport => ({
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: { name: "ai-test", version: "0.1.0" },
    generatedAt: "2026-01-01T00:00:00.000Z",
    mode: "replay",
    target: "http://app.test",
    project: { name: "Demo" },
    durationMs: 1,
    summary: summarize(tests),
    gate: evaluateGate(tests, "high", true),
    tests,
});

describe("the pull request comment shows the app's words, and acts on none of them", () => {
    it("no @mention, #n link, link or image from a test title or a failure reason", () => {
        const md = renderMarkdown(
            ciReport([ci({ title: "Greeting says hello @octocat, see #12", reason: "Expected [claim](http://evil.test) ![x](http://evil.test/p.png) but the page showed @org/team and **bold**", severityBasis: "owned by @octocat" })]),
            { comment: true },
        );
        // GitHub notifies an account named after a word-start "@", links "#12" to that issue, and renders links and images.
        expect(md).not.toMatch(/(?<!\w)@\w/);
        expect(md).not.toMatch(/#\d/);
        expect(md).not.toMatch(/(?<!\\)\[/);
        expect(md).not.toContain("**bold**");
        // The words themselves are still there to read.
        expect(md).toContain("octocat");
        expect(md).toContain("claim");
    });
});

describe("JUnit is well-formed XML whatever the failure text holds", () => {
    it("drops a half emoji, a non-character and control characters from the file", () => {
        // A 300-character cut can end between the two halves of an emoji; U+FFFE and U+0001 are not XML characters at all.
        const half = "x".repeat(299) + "😀".slice(0, 1);
        const xml = buildJunit("Suite", [
            { suite: "S", testKey: "WEB-001", title: "t", kind: "web", priority: "high", validationStatus: "NEEDS_REVIEW", validationReason: `${half}\uFFFE\u0001 end`, last: { status: "failed", durationMs: 1, error: null } },
        ]);
        expect(xml).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
        expect(xml).not.toMatch(/[\u0001\uFFFE\uFFFF]/);
        expect(xml).toContain("end");
        // A whole emoji is kept.
        expect(buildJunit("S", [{ suite: "S", testKey: "K", title: "ok 😀", kind: "web", priority: "high", validationStatus: "VALIDATED", validationReason: null }])).toContain("😀");
    });
});

const reportData = (over: Partial<ProjectReportData>): ProjectReportData => ({
    projectName: "Shop",
    application: null,
    generatedAt: "2026-01-01T00:00:00.000Z",
    total: 40,
    counts: { validated: 0, needsReview: 20, failed: 20, notRun: 0 },
    passRate: 0,
    ran: 40,
    bySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
    findings: [],
    dismissed: 0,
    confirmed: [],
    failedTests: [],
    toReview: [],
    areas: [],
    compliance: [],
    weak: [],
    compat: [],
    slowest: [],
    trend: [],
    inventory: [],
    ...over,
});

describe("the project report says when it lists only the first of many", () => {
    it("To review, could not be validated and weak tests name how many are shown", () => {
        const many = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `WEB-${i}`, title: `T${i}`, area: "A", why: "w", reason: "r" }));
        const html = renderReportHtml(
            reportData({
                toReview: many(40),
                failedTests: many(40).map(({ key, title, area, reason }) => ({ key, title, area, reason })),
                weak: many(40).map(({ key, title, reason }) => ({ key, title, reason })),
            }),
        );
        expect(html).toContain("To review (40, first 15 shown)");
        expect(html).toContain("Tests that could not be validated (40, first 15 shown)");
        expect(html).toContain("Tests that check very little (40, first 20 shown)");
        // A short list is not annotated.
        expect(renderReportHtml(reportData({ toReview: many(3) }))).toContain("To review (3)</h2>");
    });
});

describe("the sign-off page does not round 99.6 up to 100", () => {
    it("a release signed before the run sentence existed keeps the pass rate's decimal", () => {
        const view = {
            name: "2.4",
            createdAt: "2026-01-01T00:00:00.000Z",
            decision: null,
            signedBy: null,
            signedAt: null,
            sentence: "Release 2.4",
            notes: "",
            frozen: false,
            automated: {
                readiness: { label: "Needs attention", reasons: [] },
                tests: { total: 250, validated: 249, needsAttention: 1, couldNotValidate: 0, waiting: 0 },
                latestRun: { passRate: 99.6 },
                findings: { critical: 0, high: 0, medium: 1, low: 0 },
                flaky: 0,
                apiBreakingChanges: 0,
                takenAt: "2026-01-01T00:00:00.000Z",
            },
            manual: { rollup: { total: 0 }, items: [] },
            audit: [],
            signoff: { blocking: [], warnings: [] },
        } as unknown as ReleaseView;
        const html = renderReleaseHtml("Shop", view);
        expect(html).toContain("99.6% of the tests that ran passed");
        expect(html).not.toContain("100% of the tests");
    });
});

describe("an agent's findings are not lost behind the project's newest 500", () => {
    const KEY = "q5-reports-owner-key-0123";
    let platform: Platform;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let dir = "";
    let A: Seed;

    const finding = (scenario: string): CandidateFindingInput => ({
        objective: { id: "obj-1", kind: "rule", source: "R-4" },
        actions: { stepCount: 2 },
        expected: { text: "The total equals the sum of the lines.", source: "R-4" },
        observed: "The total shows 40.00 for two lines of 15.00.",
        evidence: { screenshots: [], requests: ["GET /api/cart -> 200"], console: [] },
        capture: "captured",
        independence: "independent",
        confidence: "high",
        fingerprint: findingFingerprint({ source: "R-4", expected: "The total equals the sum of the lines.", scenario }),
        modelVersion: null,
        replays: [{ label: "independence 1", outcome: "failed", failedStep: 2, summary: "Stopped at the total check" }],
    });

    beforeAll(async () => {
        for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-q5r-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "q5-reports-secret-key-0123456789", API_KEY: KEY, SCHEDULER_ENABLED: "false" }));
        app = await buildServer(platform);
        await app.ready();
        A = seedProject(platform, "Atlas shop", "https://atlas.example.test");
    }, 60_000);

    afterAll(async () => {
        await app?.close();
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("?agent= finds the agent's old finding although 500 newer ones belong to another agent", async () => {
        const mine = await platform.repo.createJob(A.projectId, A.appId, { ...DEFAULT_JOB_OPTIONS, agentId: "ux" });
        const other = await platform.repo.createJob(A.projectId, A.appId, { ...DEFAULT_JOB_OPTIONS, agentId: "accessibility" });
        const at = (day: number) => () => new Date(Date.UTC(2026, 0, day)).toISOString();
        await new CandidateFindingStore(platform.sql, at(1)).upsert({ projectId: A.projectId, jobId: mine.id, finding: finding("mine") });
        // One more than the list answers, all newer than the agent's finding.
        for (let i = 0; i <= CANDIDATE_FINDINGS_LIST_MAX; i++) await new CandidateFindingStore(platform.sql, at(2)).upsert({ projectId: A.projectId, jobId: other.id, finding: finding(`other ${i}`) });
        const res = await app.inject({ method: "GET", url: `/api/projects/${A.projectId}/candidate-findings?agent=ux`, headers: { "x-api-key": KEY } });
        expect(res.statusCode).toBe(200);
        const rows = JSON.parse(res.body).findings as Array<{ firstJobId: string }>;
        expect(rows.map((r) => r.firstJobId)).toEqual([mine.id]);
    }, 120_000);
});
