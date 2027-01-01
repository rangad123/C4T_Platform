/**
 * Owner decision 48 (audit r4-bps-10): a report's "N problems need attention" counts application defects only. On a correct API the
 * report opened with "11 problems need attention; start with GET /__reset" because documented 401/403 answers on a happy path (kept as a
 * finding to review by decision 14) and findings not verified yet counted as problems. They are listed apart, to review, in the agent
 * report, the project report and the agent's card, and an incorrect expectation gets no high severity. A throwaway database; no
 * browser, no AI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { severityOf } from "../../../src/engine/findings/score.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import type { ApiOutcome } from "../../../src/platform/agent-outcomes/api.js";
import type { AgentOutcomeCtx } from "../../../src/platform/agent-outcomes/types.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { fromCandidate } from "../../../src/platform/findings/adapters.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { composeAgentReport } from "../../../src/platform/reports/compose.js";
import { REPORT_PARTS } from "../../../src/platform/reports/compose-parts.js";
import { gatherReport, renderReportHtml } from "../../../src/platform/reports/project-report.js";

let dir: string;
let platform: Platform;
beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-to-review-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "to-review-secret-0123456789abcdefgh" } as never));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const finding = (id: string, path: string) =>
    JSON.stringify({ objective: null, actions: { stepCount: 2 }, expected: { text: "A 2xx answer", source: null }, observed: `GET ${path} answered HTTP 403`, evidence: { screenshots: [], requests: [], console: [] }, capture: "captured", independence: "independent", confidence: "medium", fingerprint: `fp-${id}`, modelVersion: null, replays: [] });

/** One failed happy-path API test, with its finding in a state and class (null: no finding at all). */
async function failedTest(pid: string, suite: string, jobId: string, n: number, f: { state: string; cls: string | null } | null) {
    const p = `/api/admin/thing${n}`;
    const spec = TestSpecSchema.parse({ testId: `API-${String(n).padStart(3, "0")}`, title: `GET ${p}: succeeds with a valid request`, kind: "api", priority: "high", tags: ["api", "happy-path"], steps: [{ action: "request", method: "GET", path: p }, { action: "assertResponse", check: "statusClass", expected: "2" }] });
    const t = platform.repo.insertTest({ projectId: pid, suiteId: suite, jobId, spec, framework: "playwright", validationStatus: "PENDING", meta: { endpoint: `GET ${p}` } });
    platform.repo.updateTest(t, { validationStatus: "NEEDS_REVIEW", reason: `The API refused a call this account was expected to make: GET ${p} answered HTTP 403.` });
    if (f) {
        const id = `f-${pid}-${n}`;
        const at = new Date().toISOString();
        platform.db.run(
            "INSERT INTO candidate_findings (id, project_id, test_id, first_job_id, last_job_id, fingerprint, status, confidence, capture, finding_json, first_seen_at, last_seen_at, created_at, updated_at, state, class) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            id, pid, t, jobId, jobId, `fp-${id}`, "candidate", "medium", "captured", finding(id, p), at, at, at, at, f.state, f.cls,
        );
    }
    return t;
}

/** 1 application defect, 9 documented-403 incorrect expectations (decision 14) and 1 candidate not verified yet. */
async function apiRun() {
    const repo = platform.repo;
    const pid = repo.createProject({ name: "Clean store" }).id as string;
    const appId = repo.createApplication(pid, "http://127.0.0.1:6537", { ...DEFAULT_JOB_OPTIONS });
    const suite = repo.getOrCreateSuite(pid, "API", "api");
    const jobId = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate" } as never)).id as string;
    const defect = await failedTest(pid, suite, jobId, 1, { state: "needs_manual_review", cls: "app_defect" });
    for (let n = 2; n <= 10; n++) await failedTest(pid, suite, jobId, n, { state: "needs_manual_review", cls: "incorrect_expectation" });
    await failedTest(pid, suite, jobId, 11, { state: "candidate", cls: null });
    const ctx = { p: platform, projectId: pid, agentId: "api", runs: [repo.getJob(jobId)!], appModel: async () => undefined } as unknown as AgentOutcomeCtx;
    return { pid, jobId, suite, defect, ctx };
}

describe("decision 48: only application defects are problems; the rest are listed to review", () => {
    it("the API agent report: 1 problem needs attention, the 10 others under To review", async () => {
        const { ctx, defect } = await apiRun();
        const r = (await composeAgentReport(ctx, {}, REPORT_PARTS))!;
        expect(r.summary.headline).toMatch(/^1 problem needs attention\b/);
        expect(r.findings[0]!.title).toContain("thing1");
        expect(r.findings.map((f) => f.testId)).toEqual([defect]);
        const review = r.sections.find((s) => s.title === "To review")!;
        expect(review.table!.rows).toHaveLength(10);
        expect(JSON.stringify(review.table!.rows)).not.toContain("thing1\"");
    });

    it("the agent's card says how many of the failed tests are to review", async () => {
        const { ctx } = await apiRun();
        const o = (await AGENT_OUTCOMES.api!.outcome(ctx)) as ApiOutcome;
        expect(o.headline).toBe("1 API call has a problem, 10 more to check. 0 of 11 checks passed");
        // Each says why it is not counted as a problem.
        for (const p of o.problems!.filter((x) => x.kind === "review")) expect(p.what).toContain(o.tests.find((t) => t.testId === p.testIds[0])!.toReview!);
    });

    it("the project report: 1 finding needs attention, 10 tests to review, and the severity count has only the defect", async () => {
        const { pid } = await apiRun();
        const d = (await gatherReport(platform.repo, platform.store, pid))!;
        expect(d.findings).toHaveLength(1);
        expect(d.toReview).toHaveLength(10);
        expect(Object.values(d.bySeverity).reduce((a, b) => a + b, 0)).toBe(1);
        const html = renderReportHtml(d);
        expect(/<p class="lead">([^<]*)<\/p>/.exec(html)![1]).toMatch(/^1 finding \(1 \w+\) needs attention, and 10 tests are to review\.$/);
        expect(html).toContain("<h2>To review (10)</h2>");
    });

    it("the project report leaves a test in quarantine out of its numbers and lists it apart", async () => {
        const { pid, defect } = await apiRun();
        const held = platform.repo.getTest(defect)!;
        const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
        platform.db.run("INSERT INTO quarantine_entries (id, project_id, test_id, reason, source, by_name, since, expires_at, status) VALUES (?,?,?,?,?,?,?,?,?)", `q-${pid}`, pid, defect, "Passed and failed on identical runs", "manual", "Asha", at(-1), at(1), "active");
        const d = (await gatherReport(platform.repo, platform.store, pid))!;
        expect([d.total, d.ran, d.counts.needsReview, d.findings.length, d.toReview.length, d.areas[0]!.total, d.areas[0]!.attention]).toEqual([10, 10, 10, 0, 10, 10, 0]);
        expect(d.quarantined).toEqual([{ key: held.testKey, title: held.title, area: "API", status: "Needs review", reason: "Passed and failed on identical runs" }]);
        expect(d.inventory.filter((t) => t.status.endsWith("(in quarantine)")).map((t) => t.key)).toEqual([held.testKey]);
        const html = renderReportHtml(d);
        expect(html).toContain("<h2>In quarantine (1)</h2>");
        expect(html).toContain("1 quarantined test is not counted in the results above.");
        // Over: it counts again, and nothing is said about quarantine.
        const later = (await gatherReport(platform.repo, platform.store, pid, new Date(Date.now() + 2 * 86_400_000)))!;
        expect([later.total, later.findings.length, later.quarantined]).toEqual([11, 1, undefined]);
        expect(renderReportHtml(later)).not.toContain("quarantine");
    });

    it("an incorrect expectation gets no high severity, even on a high-priority test", async () => {
        const { pid } = await apiRun();
        const all = await new CandidateFindingStore(platform.sql).inStates(pid, ["needs_manual_review"]);
        const wrong = all.find((f) => f.findingClass === "incorrect_expectation")!;
        const t = platform.repo.getTest(wrong.testId!)!;
        const view = fromCandidate(wrong, { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, reason: t.validationReason });
        expect(severityOf(view).severity).toBe("low");
    });
});
