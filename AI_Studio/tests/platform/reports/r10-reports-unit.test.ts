/**
 * Round 10, lane reports: what a reader is told after a run adds up and says what happened. A risky check that skipped itself is
 * "not run" (CLI, JUnit, PR check), an edited test is not a failure in JUnit, the CLI JUnit file follows the gate, counted problems
 * include the ones a check's message cut ("...and 3 more"), a claim never counts a test that did not run, and counts read in good
 * English. Real section builders, renderers and the real repository; no browser, no AI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { summarizeJob } from "../../../src/platform/quality/trends.js";
import { RISKY_SKIPPED } from "../../../src/engine/validation/risky.js";
import { collectTests, evaluateGate, summarize, type CiReport, type CiTest } from "../../../src/cli/model.js";
import type { ApiClient } from "../../../src/cli/client.js";
import { headline, renderJunit } from "../../../src/cli/render.js";
import { buildJunit, type JunitCase } from "../../../src/platform/reports/junit.js";
import type { EvidenceRef } from "../../../src/platform/reports/agent-report.js";
import type { EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { uxSections } from "../../../src/platform/reports/sections/ux.js";
import { securitySections } from "../../../src/platform/reports/sections/security.js";
import { apiSections } from "../../../src/platform/reports/sections/api.js";
import { performanceSections } from "../../../src/platform/reports/sections/performance.js";
import { accessibilitySections } from "../../../src/platform/reports/sections/accessibility.js";
import { testGenerationSections } from "../../../src/platform/reports/sections/test-generation.js";
import { renderReleaseHtml } from "../../../src/platform/reports/release-report.js";
import { renderReportHtml, type ProjectReportData } from "../../../src/platform/reports/project-report.js";
import { selectionComment } from "../../../src/platform/code-host/pr-impact.js";
import { buildFindingReport } from "../../../src/platform/issues/content.js";
import type { FindingView } from "../../../src/engine/findings/view.js";
import { addTest, seedProject } from "../../fixtures/dashboard-seed.js";

const RUN = "run-1";
function index(): EvidenceIndex {
    const refs = new Map<string, EvidenceRef>();
    const put = (r: Omit<EvidenceRef, "agentId" | "jobId">) => {
        const ref = { ...r, jobId: RUN, agentId: null } as EvidenceRef;
        refs.set(ref.id, ref);
        return ref;
    };
    return {
        projectId: "p",
        agentId: "ux",
        runIds: [RUN],
        refs: () => [...refs.values()],
        get: (id) => refs.get(id),
        artifact: (id, label) => put({ id: `art:${id}`, kind: "screenshot", label: label ?? id, artifactId: id }),
        artifactsOf: () => [],
        request: (x) => put({ id: `req:${x.testId}:${x.n}`, kind: "request", label: x.line }),
        response: (x) => put({ id: `res:${x.testId}:${x.n}`, kind: "response", label: x.line }),
        step: (x) => put({ id: `step:${x.testId}:${x.step}`, kind: "step", label: x.text }),
        metric: (x) => put({ id: `metric:${x.testId}:${x.name}`, kind: "metric", label: x.value }),
        check: (x) => put({ id: `check:${x.testId}:${x.key}`, kind: x.kind ?? "check", label: x.text }),
        test: (x) => put({ id: `test:${x.testId}`, kind: "test", label: x.label }),
        finding: (f, label) => put({ id: `finding:${f.id}`, kind: "finding", label }),
        project: (x) => put({ id: `${x.kind}:${x.key}`, kind: x.kind, label: x.label }),
        run: (jobId, label) => put({ id: `run:${jobId}`, kind: "run", label }),
    };
}
const texts = (claims: Array<{ text: string }>) => claims.map((c) => c.text);

let dataDir: string;
let platform: Platform;
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r10-reports-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "r10-reports-secret-key-0123456789" }));
}, 30_000);
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("a risky check that skipped itself in this run (reports-1, reports-2)", () => {
    it("the `ai-test` report says it did not run and why, never Passed", async () => {
        const summary = { id: "t1", testId: "API-007", title: "Delete an order", suite: "API", kind: "api", type: "functional", priority: "high", validationStatus: "VALIDATED", validationReason: null, severity: null, attempts: 1 };
        const routes: Record<string, unknown> = {
            "GET /projects/p1/tests": [summary],
            "GET /projects/p1/tests?jobId=j2": [],
            "GET /projects/p1/runs/j2": { heldBack: [] },
            "GET /tests/t1": { executions: [{ jobId: "j2", status: "skipped", error: RISKY_SKIPPED, durationMs: 0, steps: [], artifacts: [] }] },
        };
        const client: ApiClient = { json: async (m, p) => routes[`${m} ${p}`] as never, bytes: async () => Buffer.alloc(0) };
        const [t] = await collectTests(client, "p1", { files: false, jobId: "j2" });
        expect(t).toMatchObject({ outcome: "not_run", reason: RISKY_SKIPPED });
    });

    it("an earlier finding of that test is not this run's result, so the pull request check does not fail on it", async () => {
        const s = seedProject(platform, "Risky skip");
        const a = addTest(platform, s, "a");
        platform.repo.updateTest(a, { validationStatus: "NEEDS_REVIEW", reason: "Expected status 403, got 200" });
        const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [a], trigger: "deploy" });
        platform.repo.addExecution({ testId: a, scriptId: s.scripts.get("a")!, jobId: job.id, attempt: 1, status: "skipped", durationMs: 0, error: RISKY_SKIPPED, startedAt: new Date().toISOString(), steps: [] });
        platform.repo.setJobStatus(job.id, "COMPLETED");
        const summary = summarizeJob(platform.repo, platform.repo.getJob(job.id)!, "low");
        expect(summary.results).toEqual([]);
    });
});

const junitCase = (x: Partial<JunitCase>): JunitCase => ({ suite: "API", testKey: "API-007", title: "Delete an order", kind: "api", priority: "high", validationStatus: "VALIDATED", validationReason: null, ...x });

describe("the JUnit file of the project's latest results (reports-3)", () => {
    it("a newest execution that skipped itself is a skipped case with its reason, not a failure", () => {
        const xml = buildJunit("Shop", [junitCase({ last: { status: "skipped", durationMs: 0, error: RISKY_SKIPPED } })]);
        expect(xml).not.toContain("<failure");
        expect(xml).toContain(`<skipped message="${RISKY_SKIPPED.slice(0, 40)}`);
        expect(xml).toMatch(/failures="0" skipped="1"/);
    });

    it("a test whose steps were changed since its last run is skipped (not run since), not a failure", () => {
        const xml = buildJunit("Shop", [junitCase({ validationStatus: "PENDING", validationReason: "The steps were changed. Run this test again.", last: { status: "failed", durationMs: 10, error: "Expected 200, got 500" } })]);
        expect(xml).not.toContain("<failure");
        expect(xml).toMatch(/failures="0" skipped="1"/);
    });
});

const ciTest = (x: Partial<CiTest>): CiTest => ({ id: "t1", testId: "API-001", title: "Orders", suite: "API", kind: "api", type: "functional", priority: "high", outcome: "passed", validation: "VALIDATED", durationMs: 5, attempts: 1, evidence: [], ...x });
const ciReport = (tests: CiTest[], failOnFailedValidation = true): CiReport => ({
    schemaVersion: 1 as never,
    tool: { name: "ai-test", version: "x" },
    generatedAt: "2026-12-25T00:00:00Z",
    mode: "remote-rerun",
    target: "http://shop.test",
    project: { name: "Shop" },
    durationMs: 1,
    summary: summarize(tests),
    gate: evaluateGate(tests, "low", failOnFailedValidation),
    tests,
});

describe("the `ai-test` JUnit file follows the gate (reports-4)", () => {
    it("a test held back after a shared part changed fails as a held test, not as an application finding", () => {
        const xml = renderJunit(ciReport([ciTest({ outcome: "not_run", validation: "NEEDS_REVIEW", heldBack: true, reason: "A shared part it uses changed after approval." })]));
        expect(xml).toContain("<failure");
        expect(xml).not.toContain('type="application-finding"');
    });

    it("with --no-fail-on-failed-validation a test that could not be validated does not fail the file", () => {
        const r = ciReport([ciTest({ outcome: "failed", validation: "FAILED_VALIDATION", reason: "Step 2 timed out" })], false);
        expect(r.gate.passed).toBe(true);
        const xml = renderJunit(r);
        expect(xml).not.toContain("<failure");
        expect(xml).toContain("Step 2 timed out");
    });
});

describe("counts in good English (reports-5)", () => {
    it("the CLI headline, also the pull request check's title, says 1 test", () => {
        expect(headline(ciReport([ciTest({})]))).toMatch(/^1 test run · 1 passed/);
    });

    it("the pull request comment says 1 of 4 tests is proposed", () => {
        const text = selectionComment(7, "abcdef0123", 4, { tests: [{ testId: "t1", testKey: "API-001", title: "Orders", score: 9, risk: "", reasons: ["changed route"] }], fullRunRecommended: false, fullRunReasons: [], endpoints: [], unmapped: [], findings: [], notes: [] } as never);
        expect(text).toContain("1 of 4 tests is proposed for pull request #7");
    });

    it("the project report says the one test that ran passed", () => {
        const d: ProjectReportData = {
            projectName: "Shop", application: null, generatedAt: "2026-12-25T00:00:00Z", total: 1, counts: { validated: 1, needsReview: 0, failed: 0, notRun: 0 }, passRate: 100, ran: 1,
            bySeverity: { critical: 0, high: 0, medium: 0, low: 0 }, findings: [], dismissed: 0, confirmed: [], failedTests: [], toReview: [], areas: [], compliance: [], weak: [], compat: [], slowest: [], trend: [], inventory: [],
        };
        const html = renderReportHtml(d);
        expect(html).not.toContain("All 1 tests");
        expect(html).toContain("The 1 test that ran passed.");
    });

    it("a Test Case Generation report says 1 test case uses, needs and names", () => {
        const o = {
            caseAgent: true, runs: [], pages: [], tree: [{ node: "/", parent: null, page: "/", title: "Home", cases: 1 }], notOpened: 0, missing: [],
            cases: [{ id: "TC-001", title: "Sign up with a long name", type: "manual", priority: "high", page: "/", preconditions: [], steps: [], expected: [], requirement: "REQ-1", testData: [{ field: "name", kind: "boundary", value: "x".repeat(50), missing: false }, { field: "code", kind: "valid", value: "", missing: true }] }],
        };
        const all = testGenerationSections.sections(o as never, index()).flatMap((s) => texts(s.claims));
        expect(all).toContain("1 test case uses boundary values and 0 use invalid values; 0 with test data use valid values only.");
        expect(all.find((t) => t.includes("nobody could know"))).toMatch(/^1 test case needs a value/);
        expect(all.find((t) => t.includes("name the requirement") || t.includes("names the requirement"))).toMatch(/^1 of 1 test case names the requirement it checks/);
    });
});

describe("UX: a check whose message lists five problems and says “...and 3 more” (reports-6)", () => {
    const check = { check: "noConsoleErrors", summary: "8 JavaScript errors were reported", advice: "Fix the script errors.", problems: [...Array.from({ length: 5 }, (_, i) => ({ severity: "medium", text: `Error ${i + 1}` })), { severity: null, text: "...and 3 more" }] };
    const o = { runs: 1, pages: [{ path: "/", state: "problems", checks: [check], note: null, run: 1, jobId: RUN, visual: null, testId: "u1" }], counts: { problems: 1, healthy: 0, notChecked: 0, dismissed: 0 }, visualReview: false };
    it("counts all 8 in the sentence and the table", () => {
        const [section] = uxSections.sections(o as never, index());
        expect(texts(section!.claims)).toContain("Script errors on /: 8 in all.");
        expect(section!.table!.rows[0]!.cells.count).toBe(8);
    });
});

describe("Security (reports-7)", () => {
    const item = (x: Record<string, unknown>) => ({ testKey: "SEC-1", title: "Check", area: "headers", layer: "web", reason: null, finding: null, severity: null, problems: [], requested: ["GET /"], jobId: RUN, dismissed: null, ...x });
    it("the checks sentence adds up: the checks that did not run and the dismissed ones are named", () => {
        const o = {
            runs: 1, findings: [], counts: { critical: 0, high: 0, medium: 0, low: 1, notVerified: 0 },
            checks: [
                item({ testId: "s1", result: "passed" }),
                item({ testId: "s2", result: "problem", severity: "low", problems: [{ severity: "low", title: "Full page addresses may leak", where: ["/"], text: "Referrer-Policy is missing." }], reason: "x" }),
                item({ testId: "s3", result: "problem", severity: "low", problems: [{ severity: "low", title: "A", where: [], text: "A." }], dismissed: "Ana: not a bug" }),
                item({ testId: "s4", result: "not-run" }),
            ],
        };
        const [areas] = securitySections.sections(o as never, index());
        expect(texts(areas!.claims)[0]).toBe("4 checks over headers, cookies and HTTPS: 1 passed, 1 found a problem, 0 could not check, 1 dismissed by a person, 1 not run.");
    });

    it("the area table adds up to its checks: what a person dismissed and what did not run have their own columns", () => {
        const access = (testId: string, x: Record<string, unknown>) => item({ testId, area: "access", ...x });
        const o = { runs: 1, findings: [], counts: { critical: 0, high: 0, medium: 0, low: 0, notVerified: 0 }, checks: [access("s1", { result: "passed" }), access("s2", { result: "problem", dismissed: "Ana: not a bug" }), item({ testId: "s3", result: "not-run" })] };
        const t = securitySections.sections(o as never, index())[0]!.table!;
        const [first, second] = t.columns.map((c) => c.key);
        expect([first, second]).toEqual(["area", "checks"]);
        for (const r of t.rows) expect(t.columns.slice(2).reduce((n, c) => n + Number(r.cells[c.key]), 0), String(r.cells.area)).toBe(r.cells.checks);
    });

    it("a verified finding whose check passed in the newest result has its row in the risk table, as it has its finding", () => {
        const finding = (id: string, testId: string) => ({ id, testId, testKey: testId, title: `GET /${id} refuses a visitor`, area: "access", state: "VERIFIED", label: "Confirmed", severity: "high", expected: "401", observed: `GET /${id} answered 200`, steps: [], reproduced: { same: 3, of: 3 }, firstSeenAt: "", firstJobId: RUN, lastJobId: RUN });
        const held = { id: "f1", state: "VERIFIED", label: "Confirmed", verified: true };
        const o = {
            runs: 2, findings: [finding("f1", "s1"), finding("f2", "s2")], counts: { critical: 0, high: 2, medium: 0, low: 0, notVerified: 0 },
            checks: [item({ testId: "s1", area: "access", result: "problem", severity: "high", reason: "GET /f1 answered 200", finding: held, where: [] }), item({ testId: "s2", area: "access", result: "passed", where: [] })],
        };
        const rows = securitySections.sections(o as never, index()).find((s) => s.id === "security-risks")!.table!.rows;
        expect(rows).toHaveLength(securitySections.findings(o as never, index()).length);
        expect(rows.map((r) => r.cells.what)).toEqual(["GET /f1 answered 200", "GET /f2 answered 200"]);
    });

    it("a check that found more problems than its message lists says how many more", () => {
        const problems = Array.from({ length: 5 }, (_, i) => ({ severity: "low", title: `Cookie c${i} has no Secure flag`, where: [] as string[], text: `Cookie c${i} has no Secure flag. Add Secure.` }));
        const reason = `Security check failed: 8 cookies without flags\n${problems.map((p) => `- [low] ${p.text}`).join("\n")}\n- ...and 3 more`;
        const o = { runs: 1, findings: [], counts: { critical: 0, high: 0, medium: 0, low: 5, notVerified: 0 }, checks: [item({ testId: "s1", result: "problem", severity: "low", problems, reason })] };
        const found = securitySections.findings(o as never, index());
        const [f] = found;
        // One finding per problem, and the rest is said once.
        expect(found).toHaveLength(5);
        expect(found.slice(1).flatMap((x) => texts(x.claims)).some((t) => /3 more/.test(t))).toBe(false);
        expect(texts(f!.claims).some((t) => /3 more/.test(t))).toBe(true);
    });
});

describe("API (reports-8)", () => {
    const t = (x: Record<string, unknown>) => ({ testKey: "API-1", title: "t", method: "GET", path: "/a", expectedStatus: "401", contract: "not-checked", contractNote: null, jobId: RUN, answered: [], evidence: null, ...x });
    it("a no-credentials test that did not run is not said to have refused", () => {
        const o = { runs: 1, findings: [], summary: { tests: 3, passed: 2, failed: 0, notRun: 1 }, tests: [t({ testId: "a1", path: "/a", result: "pass", checks: ["auth"] }), t({ testId: "a2", path: "/b", result: "pass", checks: ["auth"] }), t({ testId: "a3", path: "/c", result: "not-run", checks: ["auth"] })] };
        const kinds = apiSections.sections(o as never, index()).find((s) => s.id === "api-check-kinds")!;
        expect(texts(kinds.claims).join(" ")).not.toContain("All 3");
    });

    it("a no-credentials test that could not be validated is not said to have let the request through", () => {
        const o = { runs: 1, findings: [], summary: { tests: 2, passed: 1, failed: 1, notRun: 0 }, tests: [t({ testId: "a1", path: "/a", result: "pass", checks: ["auth"] }), t({ testId: "a2", path: "/b", result: "fail", couldNotValidate: true, checks: ["auth"] })] };
        const kinds = apiSections.sections(o as never, index()).find((s) => s.id === "api-check-kinds")!;
        expect(texts(kinds.claims).join(" ")).not.toContain("did not refuse");
    });

    it("a workflow that did not run is not counted as completed", () => {
        const o = { runs: 1, findings: [], summary: { tests: 2, passed: 1, failed: 0, notRun: 1 }, tests: [t({ testId: "w1", title: "Order", result: "pass", checks: ["workflow"] }), t({ testId: "w2", title: "Refund", result: "not-run", checks: ["workflow"] })] };
        const wf = apiSections.sections(o as never, index()).find((s) => s.id === "api-workflows")!;
        expect(texts(wf.claims).join(" ")).not.toContain("All 2");
    });

    it("two tests of one endpoint that did not run: the endpoint is not judged", () => {
        const o = { runs: 1, findings: [], summary: { tests: 2, passed: 0, failed: 0, notRun: 2 }, tests: [t({ testId: "n1", result: "not-run" }), t({ testId: "n2", result: "not-run" })] };
        expect(texts(apiSections.limitations(o as never, index()))).toContain("2 tests did not run, so GET /a is not judged.");
    });
});

describe("Performance: calls that were not measured (reports-9)", () => {
    // A measured call has its timing (the report's evidence); one that was not measured has none.
    const call = (testId: string, verdict: string) => ({ testId, endpoint: `GET /${testId}`, verdict, note: null, metrics: verdict === "not-measured" ? [] : [{ metric: "duration", value: verdict === "over" ? 900 : 100, unit: "ms", budget: 500 }], jobId: RUN });
    it("are not said to have stayed within their budget", () => {
        const o = { runs: 1, pages: [], calls: [call("c1", "within"), call("c2", "not-measured"), call("c3", "not-measured")], load: [] };
        const calls = performanceSections.sections(o as never, index()).find((s) => s.table?.columns.some((c) => c.key === "endpoint") && s.claims.length)!;
        expect(texts(calls.claims)).toEqual(["1 call of 3 stayed within its time budget; 2 not measured."]);
    });

    it("two calls over budget read as were over their budget", () => {
        const o = { runs: 1, pages: [], calls: [call("c1", "over"), call("c2", "over"), call("c3", "within")], load: [] };
        const calls = performanceSections.sections(o as never, index()).find((s) => s.table?.columns.some((c) => c.key === "endpoint") && s.claims.length)!;
        expect(texts(calls.claims)[0]).toMatch(/^2 calls of 3 were over their time budget: /);
    });
});

describe("Accessibility: pages audited (reports-10)", () => {
    it("the limitation counts the pages audited, as the rules section does", () => {
        const page = (path: string, state: string) => ({ path, state, issues: [], review: [], moreRules: 0, note: state === "not-checked" ? "Could not be checked: timeout" : null, run: 1, jobId: RUN, testId: `a${path}` });
        const o = { runs: 1, pages: [page("/", "clean"), page("/a", "clean"), page("/b", "clean"), page("/x", "not-checked"), page("/y", "not-checked")], rules: [], counts: { issues: 0, clean: 3, notChecked: 2, dismissed: 0, needsCheck: 0 }, notAudited: ["/z"] };
        const lim = texts(accessibilitySections.limitations(o as never, index()));
        expect(lim.find((t) => t.startsWith("Audited"))).toMatch(/^Audited 3 pages of the 6 the exploration found; not audited: \/x, \/y and \/z\./);
    });
});

describe("the release sign-off page with a quarantined test (reports-11)", () => {
    it("does not claim the quarantined test is left out of the test counts it is part of", () => {
        const a = {
            readiness: { label: "Ready", reasons: [] }, tests: { total: 2, validated: 1, needsAttention: 0, couldNotValidate: 1, waiting: 0 }, latestRun: null, findings: { critical: 0, high: 0, medium: 0, low: 0 }, flaky: 0, apiBreakingChanges: 0, takenAt: "2026-12-25T00:00:00Z",
            quarantine: { count: 1, tests: [{ id: "t2", testKey: "WEB-002", title: "Cart", reason: "flaky", expiresAt: "2027-01-01T00:00:00Z" }] },
        };
        const v = { name: "1.0", createdAt: "2026-12-20T00:00:00Z", decision: null, signedBy: null, signedAt: null, sentence: "Open.", notes: "", frozen: false, automated: a, manual: { rollup: { total: 0 }, items: [] }, audit: [], signoff: { blocking: [], warnings: [] } };
        const html = renderReleaseHtml("Shop", v as never);
        expect(html).toContain("2 tests: 1 passed");
        expect(html).not.toContain("not counted above");
    });
});

describe("a filed bug's Reproduction line (reports-12)", () => {
    it("three attempts that all timed out on the same step do not read as 0 of 3 failed", () => {
        // A step the test got wrong (stepFault): an automation failure, not one of the application's (classify.ts causeOf).
        const attempt = { outcome: "failed", failedStep: 2, check: null, error: "TimeoutError: locator.click: Timeout 10000ms exceeded", requests: [], stack: [], page: "/", replay: true, stepFault: true };
        const f = { id: "f1", title: "Checkout", observed: "Timeout", expected: { text: "The order is placed", source: null }, steps: [], attempts: [attempt, attempt, attempt], account: null, layer: "ui", independence: [] } as unknown as FindingView;
        const r = buildFindingReport({ members: [f], environment: {} });
        expect(r.reproduction.join(" ")).not.toMatch(/^0 of 3/);
        expect(r.reproduction.join(" ")).toContain("3 of 3 attempts failed");
    });
});
