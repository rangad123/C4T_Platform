/**
 * Report quality RQ-B: evidence a report cites comes from the report's own runs and agent only, and the 13-field finding report names
 * what its run really kept (or says that it kept nothing) instead of a fixed "kept in AI Studio" line.
 *
 * A real platform (SQLite in a temp folder), two runs of one test, artifacts in both, one pruned, one of another project.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { findingFingerprint, type CandidateFindingInput } from "../../../src/engine/explore/finding.js";
import { FindingViewSchema, type FindingViewInput } from "../../../src/engine/findings/view.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { findingRunFiles } from "../../../src/platform/findings/report-facts.js";
import { buildFindingReport, missingFields, plainFailure } from "../../../src/platform/issues/content.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { AGENT_REPORT_VERSION, claim, type AgentReport, type EvidenceRef } from "../../../src/platform/reports/agent-report.js";
import { artifactsOfRun, assertTraceable, evidenceIndex } from "../../../src/platform/reports/evidence.js";

let dir: string;
let p: Platform;
let projectId: string;
let otherProject: string;
let testId: string;
let runA: string;
let runB: string;
const art: Record<string, string> = {};

const finding = (scenario: string): CandidateFindingInput => ({
    objective: null,
    actions: { stepCount: 2 },
    expected: { text: "The total equals the sum of the lines.", source: "R-4" },
    observed: "The total shows 40.00 for two lines of 15.00.",
    evidence: { screenshots: [], requests: [], console: [] },
    capture: "captured",
    independence: "independent",
    confidence: "high",
    fingerprint: findingFingerprint({ source: "R-4", expected: "The total equals the sum of the lines.", scenario }),
    modelVersion: null,
    replays: [],
});

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-rqb-"));
    p = bootstrap(loadConfig({ DATA_DIR: dir, LLM_PROVIDER: "anthropic" }));
    const { repo } = p;
    projectId = repo.createProject({ name: "Shop" }).id as string;
    otherProject = repo.createProject({ name: "Other" }).id as string;
    const appId = repo.createApplication(projectId, "http://localhost:5591", { ...DEFAULT_JOB_OPTIONS });
    runA = (await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "generate", agentId: "api" })).id;
    runB = (await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "generate", agentId: "security" })).id;
    const spec = TestSpecSchema.parse({ testId: "API-001", title: "Cart total", kind: "web", category: "Cart", priority: "high", steps: [{ action: "navigate", url: "/" }] });
    testId = repo.insertTest({ projectId, suiteId: repo.getOrCreateSuite(projectId, "Cart", "cart"), jobId: runA, spec, framework: "playwright", validationStatus: "NEEDS_REVIEW" }) as string;
    const exec = (jobId: string) => repo.addExecution({ testId, scriptId: null, jobId, attempt: 1, status: "failed", durationMs: 5, startedAt: new Date().toISOString(), steps: [] });
    const eA = exec(runA);
    const eB = exec(runB);
    const add = (key: string, jobId: string, kind: string, project = projectId, executionId?: string) =>
        (art[key] = repo.addArtifact({ projectId: project, jobId, testId, ...(executionId ? { executionId } : {}), kind, path: `${project}/${key}`, size: 1 }));
    add("shotA", runA, "screenshot", projectId, eA);
    add("traceA", runA, "trace", projectId, eA);
    add("prunedA", runA, "video", projectId, eA);
    add("shotB", runB, "screenshot", projectId, eB);
    add("planA", runA, "plan");
    add("foreign", runA, "screenshot", otherProject);
    p.db.run("UPDATE artifacts SET pruned_at = ? WHERE id = ?", new Date().toISOString(), art.prunedA!);
}, 30_000);

afterAll(() => {
    p?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("evidence of a run, never another run's", () => {
    it("artifactsOfRun lists only that run's unpruned files of the test, in its own project", async () => {
        expect((await artifactsOfRun(p, testId, runA)).map((a) => a.id).sort()).toEqual([art.shotA, art.traceA, art.planA].sort());
        expect((await artifactsOfRun(p, testId, runA, ["screenshot"])).map((a) => a.id)).toEqual([art.shotA]);
        expect((await artifactsOfRun(p, testId, runB)).map((a) => a.id)).toEqual([art.shotB]);
    });

    it("an index of run A refuses run B's files and facts, pruned files, another project's files and non-evidence files", async () => {
        const ix = await evidenceIndex(p, projectId, "api", [runA]);
        expect(ix.artifactsOf(testId, runA).map((r) => r.artifactId).sort()).toEqual([art.shotA, art.traceA].sort());
        expect(ix.artifactsOf(testId, runB)).toEqual([]);
        expect(ix.artifact(art.shotB!)).toBeUndefined();
        expect(ix.artifact(art.prunedA!)).toBeUndefined();
        expect(ix.artifact(art.foreign!)).toBeUndefined();
        expect(ix.artifact(art.planA!)).toBeUndefined();
        expect(ix.request({ testId, jobId: runB, n: 1, line: "GET /api/cart -> 200" })).toBeUndefined();
        expect(ix.step({ testId: "not-a-test", jobId: runA, step: 1, text: "x" })).toBeUndefined();
        expect(ix.run(runB, "Run 2")).toBeUndefined();
        const req = ix.request({ testId, jobId: runA, n: 1, line: "GET /api/cart -> 200 for qa@example.test" })!;
        expect(req).toMatchObject({ kind: "request", jobId: runA, agentId: "api", testId });
        expect(req.excerpt).not.toContain("qa@example.test");
        expect(ix.run(runA, "Run 1")).toMatchObject({ id: `run:${runA}`, jobId: runA, agentId: "api" });
        expect(ix.project({ kind: "requirement", key: "R-4", label: "Requirement R-4" })).toMatchObject({ jobId: null, agentId: null });
        // A check's key is an internal id: without a name of its own, the evidence says what kind of check it was.
        const unnamed = ix.check({ testId, jobId: runA, kind: "axe-rule", key: "color-contrast|/cart|3", text: "3 elements" })!;
        expect(unnamed.label).toMatch(/^Accessibility rule result, /);
        expect(unnamed.label).not.toContain("color-contrast|");
        // Each ref once, everything built from this index is this run's and this agent's (or project-level).
        const refs = ix.refs();
        expect(new Set(refs.map((r) => r.id)).size).toBe(refs.length);
        expect(refs.every((r) => (r.jobId === runA || r.jobId === null) && (r.agentId === "api" || r.agentId === null))).toBe(true);
    });

    it("a finding is citable, and the store finds it for a run, only from a run that saw it", async () => {
        const store = new CandidateFindingStore(p.sql);
        const f = (await store.upsert({ projectId, jobId: runB, testId, finding: finding("rqb-b") })).finding;
        const ix = await evidenceIndex(p, projectId, "api", [runA]);
        expect(ix.finding(f, "Cart total finding")).toBeUndefined();
        expect(await store.ofTests(projectId, [testId], runA)).toEqual([]);
        expect((await store.ofTests(projectId, [testId], runB))[0]?.id).toBe(f.id);
        const ixB = await evidenceIndex(p, projectId, "security", [runB]);
        expect(ixB.finding(f, "Cart total finding")).toMatchObject({ id: `finding:${f.id}`, jobId: runB, agentId: "security" });
    });
});

describe("assertTraceable", () => {
    const ref = (id: string, jobId: string | null, agentId: EvidenceRef["agentId"]): EvidenceRef => ({ id, kind: "screenshot", jobId, agentId, label: id });
    const report = (evidence: EvidenceRef[], claims = [claim("fact", "The cart total is wrong.", ["art:1"])]): AgentReport => ({
        version: AGENT_REPORT_VERSION,
        agentId: "api",
        title: "Shop: API testing report, run 1",
        generatedAt: "2026-11-28T00:00:00.000Z",
        scope: { projectName: "Shop", application: null, runs: [{ jobId: "job-a", number: 1, status: "completed", startedAt: "2026-11-28T00:00:00.000Z" }], single: true, objective: "Test the API." },
        summary: { headline: "One problem.", verdict: "problems-found", claims, author: "rules" },
        metrics: {},
        sections: [],
        findings: [],
        recommendations: [],
        limitations: [],
        missingEvidence: [],
        evidence,
        glossary: [],
    });

    it("a report citing its own run's and agent's evidence is clean", () => {
        expect(assertTraceable(report([ref("art:1", "job-a", "api"), ref("requirement:R-4", null, null)]))).toEqual([]);
    });
    it("evidence of another run is a problem, and so is the claim citing it", () => {
        const problems = assertTraceable(report([ref("art:1", "job-b", "api")]));
        expect(problems.some((x) => x.startsWith("art:1: evidence from run job-b"))).toBe(true);
        expect(problems.some((x) => /^c:\w+: cites art:1 .*not this run's or this agent's/.test(x))).toBe(true);
    });
    it("evidence of another agent is a problem", () => {
        expect(assertTraceable(report([ref("art:1", "job-a", "security")]))).toContainEqual(expect.stringMatching(/^art:1: evidence of the security agent/));
    });
    it("a claim citing evidence the report does not hold, or a fact citing none, is a problem; a recommendation may cite none", () => {
        expect(assertTraceable(report([], [claim("observation", "Saw it.", ["art:9"])]))).toContainEqual(expect.stringMatching(/cites art:9 .*not in the report's evidence/));
        expect(assertTraceable(report([], [claim("fact", "No evidence.")]))).toContainEqual(expect.stringMatching(/a fact \(summary\) cites no evidence/));
        expect(assertTraceable(report([], [claim("recommendation", "Fix the total.")]))).toEqual([]);
    });
    it("a ref listed twice is a problem", () => {
        expect(assertTraceable(report([ref("art:1", "job-a", "api"), ref("art:1", "job-a", "api")]))).toContainEqual("art:1: the evidence id is listed twice");
    });
});

describe("the 13-field report names what its run kept", () => {
    const view = (over: Partial<FindingViewInput> = {}) =>
        FindingViewSchema.parse({
            id: "f-1",
            projectId: "p-1",
            source: { kind: "exploration", id: "f-1" },
            state: "confirmed",
            title: "Cart total",
            testId: "t-1",
            detectedAt: "2026-11-21T10:00:00.000Z",
            expected: { text: "The total equals the sum of the lines.", source: "R-4", stated: "explicit" },
            observed: "The total shows 40.00 for two lines of 15.00.",
            steps: [{ action: "navigate", url: "/cart" }],
            attempts: [1, 2].map(() => ({ outcome: "failed" as const, failedStep: 1, check: "exactText" })),
            ...over,
        });
    const RUN = { jobId: "867cf5f4-675c-4c39-a047-01df1ed2c002", seenAt: "2026-11-24T00:43:47.000Z" };

    it("never claims files it did not look up, and says so when the run kept none", () => {
        const none = buildFindingReport({ members: [view()], environment: {} });
        expect(none.evidence.join(" ")).not.toMatch(/kept in AI Studio/i);
        expect(none.evidence).toEqual(["No request or answer was recorded for the failing attempt."]);
        expect(missingFields(none)).toContain("evidence");
        const empty = buildFindingReport({ members: [view()], environment: {}, run: RUN, kept: [] });
        expect(empty.evidence).toContain("No screenshot, trace or network record was kept for run 867cf5f4.");
        expect(empty.environment).toEqual(["Run: run 867cf5f4, last seen 2026-11-24"]);
    });

    it("lists the kept files by kind for the finding's own run", () => {
        const r = buildFindingReport({ members: [view()], environment: {}, run: RUN, kept: [{ kind: "screenshot" }, { kind: "screenshot" }, { kind: "trace" }, { kind: "evidence" }], evidenceUrl: "https://studio.example.test/#/tests/t-1" });
        expect(r.evidence.at(-1)).toBe("Kept in AI Studio for run 867cf5f4: 2 screenshots, 1 trace, 1 network and console record (link below). Screenshots are never attached to a report.");
        expect(missingFields(r)).not.toContain("evidence");
        // A run that kept traces but no picture says so (stored run eng-fix3-report f3dbcc11: 4 traces, no screenshot).
        expect(buildFindingReport({ members: [view()], environment: {}, run: RUN, kept: [{ kind: "trace" }] }).evidence.at(-1)).toBe("Kept in AI Studio for run 867cf5f4: 1 trace. No screenshot was kept. Screenshots are never attached to a report.");
        expect(r.reproduction).toEqual(["2 of 2 attempts failed the same way."]);
        // A report of many findings says that once for all of them (project-report.ts); the files are still named (RQ-G).
        expect(buildFindingReport({ members: [view()], environment: {}, run: RUN, kept: [{ kind: "trace" }], neverAttachedSaidOnce: true }).evidence.at(-1)).toBe("Kept in AI Studio for run 867cf5f4: 1 trace. No screenshot was kept.");
    });

    it("the next step points at listed requests only when some are listed", () => {
        const noReq = view({ attempts: [1, 2, 3].map(() => ({ outcome: "failed" as const, failedStep: 1, check: "exactText" })) });
        expect(buildFindingReport({ members: [noReq], environment: {} }).nextStep[0]).toBe("Follow the steps on the application and compare what it shows at the failing step with the expected result.");
        const withReq = view({ attempts: [1, 2, 3].map(() => ({ outcome: "failed" as const, failedStep: 1, check: "exactText", requests: [{ method: "GET", path: "/api/cart", status: 200, own: true }] })) });
        expect(buildFindingReport({ members: [withReq], environment: {} }).nextStep[0]).toMatch(/listed under Evidence/);
    });

    it("findingRunFiles reads the finding's own run (last, else first) and only its files", async () => {
        const got = await findingRunFiles(p.sql, { testId, firstJobId: runB, lastJobId: runA });
        expect(got.run?.jobId).toBe(runA);
        expect(got.kept!.map((k) => k.id).sort()).toEqual([art.shotA, art.traceA].sort());
        expect(await findingRunFiles(p.sql, { testId, firstJobId: null, lastJobId: null })).toEqual({});
    });
});

describe("runner matcher text in plain words (RQ-F: 30 reports quoted it)", () => {
    // The stored inputs of eng-fix3-report bench-rbac (findings 3482e109, b6f33cdc, acb057ad, e26143c9), as their attempts kept them.
    it("turns Playwright's matcher output into what was expected and what came back", () => {
        expect(plainFailure("Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 400\nReceived: 201", "status")).toEqual({ plain: "Expected HTTP 400, got 201", raw: true });
        expect(plainFailure("Error: expect(locator).toBeVisible() failed\n\nLocator: getByText('at least 8 characters')\nExpected: visible\nTimeout: 8000ms\nError: element(s) not found", "visible").plain).toBe("“at least 8 characters” was not found on the page (waited 8000ms)");
        expect(plainFailure('24. Verify url = /notes/n17 expect(page).toHaveURL(expected) failed\nExpected pattern: /\\/notes\\/n17/i\nReceived string: "http://127.0.0.1:8300/notes/n19"').plain).toBe('Verify url = /notes/n17: expected /\\/notes\\/n17/i, got "http://127.0.0.1:8300/notes/n19"');
        expect(plainFailure("expect(received).toBe(expected) // Object.is equality").plain).toBe("The checked value differed from what the test expected; the run did not record either value");
        expect(plainFailure("The total shows 40.00 for two lines of 15.00.")).toEqual({ plain: "The total shows 40.00 for two lines of 15.00.", raw: false });
    });

    it("the report's Actual and Title carry no matcher text; the raw line is kept once under Evidence", () => {
        const v = FindingViewSchema.parse({
            id: "f-2",
            projectId: "p-1",
            source: { kind: "execution", id: "t-2" },
            state: "confirmed",
            title: "Refused with the documented HTTP 400",
            testId: "t-2",
            detectedAt: "2026-11-21T10:00:00.000Z",
            expected: { text: "Refused with HTTP 400", source: "R-1", stated: "explicit" },
            observed: "expect(received).toBe(expected) // Object.is equality",
            steps: [{ action: "request", method: "POST", url: "/api/notes" }],
            attempts: [{ outcome: "failed", failedStep: 1, check: "status", error: "Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 400\nReceived: 201", requests: [{ method: "POST", path: "/api/notes", status: 201, own: true }] }],
        });
        const r = buildFindingReport({ members: [v], environment: {} });
        expect([...r.title, ...r.actual].join(" ")).not.toMatch(/expect\(|Object\.is/);
        expect(r.actual).toEqual(["Expected HTTP 400, got 201"]);
        expect(r.evidence.filter((l) => l.startsWith("Test runner output: "))).toHaveLength(1);
    });
});

describe("the stored AI analysis", () => {
    const v = FindingViewSchema.parse({
        id: "f-3",
        projectId: "p-1",
        source: { kind: "exploration", id: "f-3" },
        state: "confirmed",
        title: "Order total",
        testId: "t-3",
        detectedAt: "2026-11-21T10:00:00.000Z",
        expected: { text: "The total equals the sum of the lines.", source: "R-4", stated: "explicit" },
        observed: "The total shows 40.00 for two lines of 15.00.",
        steps: [{ action: "navigate", url: "/cart" }],
        attempts: [1, 2, 3].map(() => ({ outcome: "failed" as const, failedStep: 1, check: "exactText" })),
    });
    it("is shown as the AI's reading under Likely cause, and its next step replaces the template", () => {
        const r = buildFindingReport({ members: [v], environment: {}, analysis: { text: "The total adds the shipping twice.", next: "Check requirement 6.5." } });
        expect(r.likelyCause.at(-1)).toBe("AI analysis (a reading of the evidence, not verified): The total adds the shipping twice.");
        expect(r.nextStep).toEqual(["Check requirement 6.5."]);
        expect(buildFindingReport({ members: [v], environment: {}, analysis: { text: "x", next: null } }).nextStep[0]).not.toBe("Check requirement 6.5.");
    });
});
