/**
 * Reports audit 2026-12-11 (c4t-scratch/quality-2026-12-11/audit-reports.md, reports-1 to reports-8): the numbers and links a report
 * shows must match what happened. Expected values come from the audit's cases, not from a run of the code. The composer cases use a
 * scripted outcome; the rest read a throwaway database. No browser, no AI.
 *
 *   node scripts/with-lock.mjs heavy -- npx vitest run tests/platform/reports/report-audit-2026-12-unit.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import type { AgentOutcomeCtx } from "../../../src/platform/agent-outcomes/types.js";
import type { UxOutcome, UxPage } from "../../../src/platform/agent-outcomes/ux.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { REPORT_FIELDS, type FindingReport } from "../../../src/platform/issues/content.js";
import { saveRunSummary, summarizeJob } from "../../../src/platform/quality/trends.js";
import { DEFAULT_JOB_OPTIONS, type JobRow, type ValidationState } from "../../../src/platform/repo.js";
import type { EvidenceRef } from "../../../src/platform/reports/agent-report.js";
import { analyse } from "../../../src/platform/reports/analysis.js";
import { composeAgentReport } from "../../../src/platform/reports/compose.js";
import { assertTraceable, type EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { gatherReport, renderReportHtml } from "../../../src/platform/reports/project-report.js";
import { REPORT_SECTIONS } from "../../../src/platform/reports/sections/index.js";
import { buildRunDetail } from "../../../src/platform/runs/run-view.js";
import { addVariantExecution } from "../../../src/platform/runs/variants-store.js";

// ── the agent report composer (reports-2, reports-3) ──────────────────────────────────────────────────────────────────────────

const RUN = "run-1";
function index(): EvidenceIndex {
    const refs = new Map<string, EvidenceRef>();
    const put = (r: Pick<EvidenceRef, "id" | "kind" | "label">) => {
        if (!refs.has(r.id)) refs.set(r.id, { ...r, jobId: RUN, agentId: null } as EvidenceRef);
        return refs.get(r.id)!;
    };
    return {
        projectId: "p",
        agentId: "ux",
        runIds: [RUN],
        refs: () => [...refs.values()],
        get: (id) => refs.get(id),
        artifact: (id, label) => put({ id: `art:${id}`, kind: "screenshot", label: label ?? id }),
        artifactsOf: () => [],
        request: (x) => put({ id: `req:${x.testId}:${x.n}`, kind: "request", label: x.line }),
        response: (x) => put({ id: `res:${x.testId}:${x.n}`, kind: "response", label: x.line }),
        step: (x) => put({ id: `step:${x.testId}:${x.step}`, kind: "step", label: x.text }),
        metric: (x) => put({ id: `metric:${x.testId}:${x.name}`, kind: "metric", label: x.value }),
        check: (x) => put({ id: `check:${x.testId}:${x.key}`, kind: x.kind ?? "check", label: x.label ?? x.key }),
        test: (x) => put({ id: `test:${x.testId}`, kind: "test", label: x.label }),
        finding: (f, label) => put({ id: `finding:${f.id}`, kind: "finding", label }),
        project: (x) => ({ id: `${x.kind}:${x.key}`, kind: x.kind, label: x.label, jobId: null, agentId: null }) as EvidenceRef,
        run: (jobId, label) => put({ id: `run:${jobId}`, kind: "run", label }),
    };
}
const job = { id: RUN, projectId: "p", applicationId: "a", status: "COMPLETED", options: {}, progress: {}, counters: {}, error: null, attempts: 1, cancelRequested: false, createdAt: "2026-12-10T08:00:00Z", startedAt: "2026-12-10T08:00:00Z", finishedAt: "2026-12-10T08:05:00Z", updatedAt: "2026-12-10T08:05:00Z" } as unknown as JobRow;
async function uxReport(outcome: UxOutcome) {
    const ctx = { p: { repo: { getProject: () => ({ name: "Shop" }), getLatestApplicationPublic: () => ({ url: "https://shop.test/" }) } }, projectId: "p", agentId: "ux", runs: [job], appModel: async () => undefined } as unknown as AgentOutcomeCtx;
    return (await composeAgentReport(
        ctx,
        { jobId: RUN, now: new Date("2026-12-11T08:00:00Z"), strict: true },
        { evidenceIndex: async () => index(), sections: REPORT_SECTIONS, analyse, assertTraceable, outcomes: { ux: { outcome: async () => outcome, runOutcome: async () => outcome, headline: AGENT_OUTCOMES.ux!.headline } } },
    ))!;
}
const brokenOn = (p: string, n: number, visual: UxPage["visual"] = null): UxPage => ({
    path: p,
    state: "problems",
    checks: [{ check: "noBrokenLinks", summary: "1 link on this page is broken", problems: [{ severity: "medium", text: "/gone returned HTTP 404" }], advice: "Fix or remove the listed links." }],
    note: null,
    run: 1,
    jobId: RUN,
    visual,
    testId: `u${n}`,
});
const LINKS: UxOutcome = { runs: 1, pages: [brokenOn("/a", 1), brokenOn("/b", 2), brokenOn("/c", 3)], counts: { problems: 3, healthy: 0, notChecked: 0, dismissed: 0 }, visualReview: false };

describe("reports-2: the UX report lists each problem once", () => {
    it("the same broken link on three pages is one finding, and the headline counts one problem", async () => {
        const r = await uxReport(LINKS);
        expect(r.findings.map((f) => f.title)).toEqual(["A link leads to a page that does not exist: /gone"]);
        expect(r.findings[0]!.affected).toEqual(["/a", "/b", "/c"]);
        expect(r.summary.headline).toMatch(/^1 problem needs attention/);
    });

    it("an AI screen review note joins as its own finding and does not repeat the rule-based ones", async () => {
        const look = { state: "please-look" as const, notes: [{ severity: "low" as const, text: "The footer overlaps the cart button." }], note: null, screenshot: "shot-1", run: 1, jobId: RUN, testId: "v1" };
        const r = await uxReport({ ...LINKS, pages: [brokenOn("/a", 1, look), brokenOn("/b", 2), brokenOn("/c", 3)], visualReview: true });
        expect(r.findings.map((f) => f.title).sort()).toEqual(["/a: the AI screen review asks a person to look", "A link leads to a page that does not exist: /gone"]);
        // The note is a suggestion on the page, so the report counts the broken link only.
        expect(r.summary.headline).toMatch(/^1 problem needs attention/);
        const clean = await uxReport({ ...LINKS, pages: [{ ...brokenOn("/a", 1, look), state: "healthy", checks: [] }], counts: { problems: 0, healthy: 1, notChecked: 0, dismissed: 0 }, visualReview: true });
        expect(clean.summary.verdict).toBe("no-problems-found");
        expect(clean.summary.headline).toBe("1 low issue to consider.");
    });
});

describe("reports-3: a run reference opens the run", () => {
    it("links to the agent's run page, the address the web app routes", async () => {
        const r = await uxReport(LINKS);
        const run = r.evidence.find((e) => e.kind === "run")!;
        expect(run.href).toBe(`#/projects/p/agents/ux/runs/${RUN}`);
    });
});

// ── stored data (reports-1, reports-4, reports-5, reports-6, reports-8) ──────────────────────────────────────────────────────

let platform: Platform;
let dir = "";
let n = 0;
beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-report-audit-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "report-audit-secret-0123456789abcdef" } as never));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

function project() {
    const repo = platform.repo;
    const pid = repo.createProject({ name: `Shop ${++n}` }).id as string;
    const appId = repo.createApplication(pid, "http://127.0.0.1:6536", { ...DEFAULT_JOB_OPTIONS });
    const suite = repo.getOrCreateSuite(pid, "General", "general");
    const test = (status: ValidationState, reason?: string) => {
        const k = ++n;
        const spec = TestSpecSchema.parse({ testId: `WEB-${String(k).padStart(3, "0")}`, title: `Check ${k}`, kind: "web", priority: "high", steps: [{ action: "navigate", url: "/" }, { action: "assert", check: "text", locator: { by: "css", value: "#t" }, expected: String(k) }] });
        const id = repo.insertTest({ projectId: pid, suiteId: suite, jobId: null, spec, framework: "playwright", validationStatus: "PENDING" });
        if (status !== "PENDING") repo.updateTest(id, { validationStatus: status, reason });
        return id;
    };
    const validate = async (testIds: string[]) => (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds } as never)).id as string;
    const exec = (testId: string, jobId: string, status: string) => repo.addExecution({ testId, scriptId: null, jobId, attempt: 1, status, durationMs: 10, startedAt: new Date().toISOString(), steps: [] });
    return { repo, pid, test, validate, exec };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("reports-1: an extra browser's result is not the test's result", () => {
    it("a test that passed, then was unavailable on webkit in the same run, counts as passed", async () => {
        const { repo, test, validate, exec } = project();
        const t = test("VALIDATED");
        const j = await validate([t]);
        exec(t, j, "passed");
        await tick();
        addVariantExecution(platform.db, { testId: t, scriptId: null, jobId: j, variant: "webkit", status: "unavailable", reason: "WebKit is not installed.", durationMs: 0, startedAt: new Date().toISOString(), steps: [] });
        const s = summarizeJob(repo, repo.getJob(j)!, "low");
        expect(s.results.map((r) => r.s)).toEqual(["p"]);
        expect(s.passRate).toBe(100);
    });
});

describe("reports-4: an older run keeps its findings when the test runs again", () => {
    it("run 1 still shows its finding after run 2", async () => {
        const { repo, test, validate, exec } = project();
        const t = test("NEEDS_REVIEW", "The total is wrong.");
        const first = await validate([t]);
        exec(t, first, "failed");
        repo.setJobStatus(first, "PARTIALLY_COMPLETED");
        saveRunSummary(platform.db, summarizeJob(repo, repo.getJob(first)!, "low"));
        await tick();
        const second = await validate([t]);
        exec(t, second, "failed");
        repo.setJobStatus(second, "PARTIALLY_COMPLETED");
        expect(buildRunDetail(repo, repo.getJob(first)!).counts).toMatchObject({ findings: 1, failed: 0 });
    });
});

const bug = (): FindingReport => Object.fromEntries(REPORT_FIELDS.map((k) => [k, [`${k} of the bug`]])) as FindingReport;
const lead = (html: string) => /<p class="lead">([^<]*)<\/p>/.exec(html)![1];

describe("reports-5: the project report's first line says what happened", () => {
    it("when nothing has run, it says so instead of \"0 findings need attention\"", async () => {
        const { repo, pid, test } = project();
        for (let i = 0; i < 12; i++) test("PENDING");
        const d = (await gatherReport(repo, platform.store, pid))!;
        expect(lead(renderReportHtml(d))).toBe("None of the 12 tests has run yet.");
    });

    it("an open confirmed bug is in the first line even when every test that ran passed", async () => {
        const { repo, pid, test } = project();
        for (let i = 0; i < 5; i++) test("VALIDATED");
        const d = (await gatherReport(repo, platform.store, pid))!;
        expect(lead(renderReportHtml({ ...d, confirmed: [bug()] }))).toBe("1 confirmed bug is open; all 5 tests that ran passed.");
    });
});

describe("reports-6: a finding keeps the pass rate under 100%", () => {
    it("249 passed and 1 finding is 99.6%, not 100%", async () => {
        const { repo, pid, test } = project();
        platform.db.tx(() => {
            for (let i = 0; i < 249; i++) test("VALIDATED");
            test("NEEDS_REVIEW", "The total is wrong.");
        });
        const d = (await gatherReport(repo, platform.store, pid))!;
        expect(d.passRate).toBe(99.6);
    });
});

describe("reports-7: a finding a person marked \"not a bug\" is no problem in the project report", () => {
    it("is left out of the problem list and counts, and its test keeps the status it ran with", async () => {
        const { repo, pid, test } = project();
        test("VALIDATED");
        const real = test("NEEDS_REVIEW", "The total is wrong.");
        const ruledOut = test("NEEDS_REVIEW", "The banner is cut off.");
        const at = new Date().toISOString();
        platform.db.run(
            "INSERT INTO candidate_findings (id, project_id, test_id, fingerprint, status, confidence, capture, finding_json, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            "ruled-out", pid, ruledOut, "fp-ruled-out", "candidate", "high", "captured", "{}", at, at, at, at, "not_a_bug",
        );
        const d = (await gatherReport(repo, platform.store, pid))!;
        expect(d.findings.map((f) => f.key)).toEqual([repo.getTest(real)!.testKey]);
        expect(Object.values(d.bySeverity).reduce((a, b) => a + b, 0)).toBe(1);
        expect(d.counts).toMatchObject({ validated: 1, needsReview: 2 });
        expect(d.passRate).toBe(33.3);
        expect(lead(renderReportHtml(d))).toMatch(/^1 finding \(.*\) needs attention\. 1 was marked not a bug by a person\.$/);
    });

    it("a test with another finding still open stays a problem", async () => {
        const { repo, pid, test } = project();
        const t = test("NEEDS_REVIEW", "The total is wrong.");
        const at = new Date().toISOString();
        const put = (id: string, state: string, cls: string | null = null) =>
            platform.db.run(
                "INSERT INTO candidate_findings (id, project_id, test_id, fingerprint, status, confidence, capture, finding_json, first_seen_at, last_seen_at, created_at, updated_at, state, class) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                id, pid, t, `fp-${id}`, "candidate", "high", "captured", "{}", at, at, at, at, state, cls,
            );
        put("step-3", "not_a_bug");
        // An open finding verification classed an application defect: one not verified yet is listed to review instead (owner decision 48,
        // to-review-unit.test.ts).
        put("step-5", "reproduced", "app_defect");
        const d = (await gatherReport(repo, platform.store, pid))!;
        expect(d.findings.map((f) => f.key)).toEqual([repo.getTest(t)!.testKey]);
        expect(lead(renderReportHtml(d))).toMatch(/^1 finding \(.*\) needs attention\.$/);
    });
});

describe("reports-8: more than 500 findings never hide an older confirmed bug", () => {
    it("the project report and the run's evidence still find it", async () => {
        const { repo, pid, test, validate } = project();
        const t = test("VALIDATED");
        const j = await validate([t]);
        const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
        const finding = (observed: string) =>
            JSON.stringify({ objective: null, actions: { stepCount: 1 }, expected: { text: "The total adds up.", source: null }, observed, evidence: { screenshots: [], requests: [], console: [] }, capture: "captured", independence: "independent", confidence: "high", fingerprint: `fp-${observed}`, modelVersion: null, replays: [] });
        const add = (id: string, state: string, at: string, extra: { testId?: string; jobId?: string } = {}) =>
            platform.db.run(
                "INSERT INTO candidate_findings (id, project_id, test_id, first_job_id, last_job_id, fingerprint, status, confidence, capture, finding_json, confidence_json, first_seen_at, last_seen_at, created_at, updated_at, state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                id, pid, extra.testId ?? null, extra.jobId ?? null, extra.jobId ?? null, `fp-${id}`, "candidate", "high", "captured", finding(id), JSON.stringify({ confidence: "high" }), at, at, at, at, state,
            );
        add("old-bug", "confirmed", iso(200), { testId: t, jobId: j });
        platform.db.tx(() => {
            for (let i = 0; i < 501; i++) add(`noise-${i}`, "not_a_bug", iso(1));
        });
        const d = (await gatherReport(repo, platform.store, pid))!;
        expect(d.confirmed).toHaveLength(1);
        expect((await new CandidateFindingStore(platform.sql).ofTests(pid, [t], j))[0]?.id).toBe("old-bug");
    });
});
