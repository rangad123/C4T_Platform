/**
 * Round 8, lane reports: every finding keeps a next step when the report's list is cut, the summary's count of findings agrees with its
 * headline, a stopped run reads as stopped, a SARIF alert keeps its identity across runs, the CI table counts quarantined failures, and
 * a page that was not measured is never named as checked. Pure: real section builders and analysis over a scripted evidence index;
 * no database, no browser, no AI.
 */
import { describe, expect, it } from "vitest";
import type { AgentOutcomeCtx, AgentOutcomeModule } from "../../../src/platform/agent-outcomes/types.js";
import { outcome as performanceOutcome } from "../../../src/platform/agent-outcomes/performance.js";
import type { JobRow } from "../../../src/platform/repo.js";
import type { EvidenceRef } from "../../../src/platform/reports/agent-report.js";
import { findingNext } from "../../../src/platform/reports/agent-report-html.js";
import { analyse } from "../../../src/platform/reports/analysis.js";
import { composeAgentReport } from "../../../src/platform/reports/compose.js";
import type { EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { REPORT_SECTIONS } from "../../../src/platform/reports/sections/index.js";
import { renderHtml, renderMarkdown, renderSarif } from "../../../src/cli/render.js";
import { summarize, type CiReport, type CiTest } from "../../../src/cli/model.js";

const RUN = "run-1";
/** An index over the report's runs only, as RQ-B's is. */
function index(runIds: readonly string[]): EvidenceIndex {
    const refs = new Map<string, EvidenceRef>();
    const put = (r: Omit<EvidenceRef, "agentId" | "jobId">, jobId: string | null) => {
        if (jobId !== null && !runIds.includes(jobId)) return undefined;
        const ref = { ...r, jobId, agentId: null } as EvidenceRef;
        refs.set(ref.id, ref);
        return ref;
    };
    return {
        projectId: "p",
        agentId: "accessibility",
        runIds: [...runIds],
        refs: () => [...refs.values()],
        get: (id) => refs.get(id),
        artifact: (id, label) => put({ id: `art:${id}`, kind: "screenshot", label: label ?? id, artifactId: id }, RUN),
        artifactsOf: () => [],
        request: (x) => put({ id: `req:${x.testId}:${x.n}`, kind: "request", label: x.line }, x.jobId),
        response: (x) => put({ id: `res:${x.testId}:${x.n}`, kind: "response", label: x.line }, x.jobId),
        step: (x) => put({ id: `step:${x.testId}:${x.step}`, kind: "step", label: x.text }, x.jobId),
        metric: (x) => put({ id: `metric:${x.testId}:${x.name}`, kind: "metric", label: x.value }, x.jobId),
        check: (x) => put({ id: `check:${x.testId}:${x.key}`, kind: x.kind ?? "check", label: x.text }, x.jobId),
        test: (x) => put({ id: `test:${x.testId}`, kind: "test", label: x.label }, x.jobId),
        finding: (f, label) => put({ id: `finding:${f.id}`, kind: "finding", label }, [f.firstJobId, f.lastJobId].find((j) => j && runIds.includes(j)) ?? "other"),
        project: (x) => put({ id: `${x.kind}:${x.key}`, kind: x.kind, label: x.label }, null)!,
        run: (jobId, label) => put({ id: `run:${jobId}`, kind: "run", label }, jobId),
    };
}
const job = (status: string, extra: Partial<JobRow> = {}) =>
    ({ id: RUN, projectId: "p", applicationId: "a", status, options: {}, progress: {}, counters: {}, error: null, attempts: 1, cancelRequested: false, createdAt: "2026-12-20T10:00:00Z", startedAt: "2026-12-20T10:00:00Z", finishedAt: null, updatedAt: "2026-12-20T10:00:00Z", ...extra }) as unknown as JobRow;
const ctx = (agentId: string, runs: JobRow[]) =>
    ({ p: { repo: { getProject: () => ({ name: "Shop" }), getLatestApplicationPublic: () => ({ url: "http://shop.test" }) } }, projectId: "p", agentId, runs, appModel: async () => undefined }) as unknown as AgentOutcomeCtx;
const scripted = (o: unknown, headline: string | null = "h"): AgentOutcomeModule<unknown> => ({ outcome: async () => o, runOutcome: async () => o, headline: () => headline });

async function report(agentId: string, o: unknown, run: JobRow, opts: { single?: boolean; module?: AgentOutcomeModule<unknown> } = {}) {
    const r = await composeAgentReport(ctx(agentId, [run]), { now: new Date("2026-12-24T00:00:00Z"), ...(opts.single ? { jobId: run.id } : {}) }, {
        evidenceIndex: async (_p, _x, _a, ids) => index(ids),
        sections: REPORT_SECTIONS as never,
        outcomes: { [agentId]: opts.module ?? scripted(o) } as never,
        analyse,
    });
    return r!;
}

/** An accessibility outcome of one page that breaks these rules (one element each). */
const a11y = (rules: Array<{ rule: string; severity: string; belowLevel?: true }>) => ({
    runs: 1,
    pages: [{ path: "/", state: "issues", issues: rules.map((r) => ({ rule: r.rule, severity: r.severity, help: `Fix ${r.rule}`, elements: 1, where: `div.${r.rule}` })), review: [], moreRules: 0, note: null, run: 1, jobId: RUN, testId: "a1" }],
    rules: rules.map((r) => ({ ...r, help: `Fix ${r.rule}`, pages: 1, elements: 1 })),
    counts: { issues: 1, clean: 0, notChecked: 0, dismissed: 0, needsCheck: 0 },
});

describe("agent report", () => {
    it("every finding keeps a next step when the list of next steps is cut at ten", async () => {
        const r = await report("accessibility", a11y(Array.from({ length: 13 }, (_, i) => ({ rule: `rule-${String(i).padStart(2, "0")}`, severity: "serious" }))), job("COMPLETED"));
        expect(r.findings).toHaveLength(13);
        expect(r.recommendations.length).toBeLessThanOrEqual(10);
        expect(r.findings.filter((f) => findingNext(r, f).length === 0).map((f) => f.title)).toEqual([]);
        // The cut one is the finding's own advice, not another finding's.
        const last = r.findings.find((f) => f.id === "rule:rule-12")!;
        expect(findingNext(r, last).map((c) => c.text)).toEqual([expect.stringContaining("Fix rule-12: fix 1 element")]);
    });

    it("counts problems and issues to consider together as findings, never as problems", async () => {
        const r = await report("accessibility", a11y([{ rule: "r1", severity: "serious" }, { rule: "r2", severity: "minor", belowLevel: true }, { rule: "r3", severity: "minor", belowLevel: true }]), job("COMPLETED"));
        expect(r.summary.headline).toMatch(/^1 problem needs attention/);
        const texts = r.summary.claims.map((c) => c.text);
        expect(texts.some((t) => t.startsWith("Of the 3 findings:"))).toBe(true);
        expect(texts.join(" ")).not.toContain("Of the 3 problems");
    });

    it("a stopped run reads as stopped in the scope, and the stop's marker is not quoted as what the run reported", async () => {
        const r = await report("accessibility", a11y([{ rule: "r1", severity: "serious" }]), job("FAILED", { cancelRequested: true, error: "Cancelled" }), { single: true });
        expect(r.sections[0]!.claims[0]!.text).toMatch(/^Run 1 \(stopped, started 2026-12-20\)/);
        expect(r.limitations.map((c) => c.text)).toContain("Run 1 was stopped before it finished; what it had not reached is not checked.");
        expect(JSON.stringify(r)).not.toContain("Cancelled");
    });

    it("a performance run that measured nothing never says it checked those pages or found no problem", async () => {
        const page = (path: string, testId: string) => ({ testId, path, title: path, signedIn: false, verdict: "not-measured", note: "Could not be checked: the page did not load", jobId: RUN, metrics: [] });
        const o = { runs: 1, pages: [page("/", "p1"), page("/search", "p2")], calls: [], load: [] };
        expect(performanceOutcome.headline(o as never)).toBe("0 pages timed, 2 not measured");
        const r = await report("performance", o, job("COMPLETED"), { module: { ...performanceOutcome, outcome: async () => o, runOutcome: async () => o } as never });
        expect(r.summary.verdict).toBe("incomplete");
        expect(r.summary.headline).not.toMatch(/No problem was found/);
        expect(r.sections[0]!.claims[0]!.text).not.toMatch(/checked/);
    });

    it("a security check that could not check is not named as checked", async () => {
        const check = (testId: string, title: string, result: string) => ({ testId, testKey: testId, title, area: "headers", layer: "web", result, reason: result === "could-not-check" ? "The page did not answer." : null, finding: null, severity: null, problems: [], requested: ["GET /"], jobId: RUN, dismissed: null });
        const o = { runs: 1, checks: [check("s1", "Browser security headers are set (/)", "could-not-check"), check("s2", "No exposed files", "passed")], findings: [], counts: { critical: 0, high: 0, medium: 0, low: 0, notVerified: 0 } };
        const r = await report("security", o, job("COMPLETED"));
        const scope = r.sections[0]!.claims[0]!.text;
        expect(scope).toContain("checked 1 check");
        expect(scope).not.toContain("Browser security headers are set");
    });
});

describe("CI summary", () => {
    it("the pull request table and the HTML page count quarantined failures, so the run's numbers add up", () => {
        const t = (testId: string, outcome: CiTest["outcome"], quarantined = false): CiTest => ({ id: testId, testId, title: testId, suite: "Checkout", kind: "web", type: "functional", priority: "medium", outcome, validation: outcome === "passed" ? "VALIDATED" : "FAILED_VALIDATION", durationMs: 1, attempts: 1, evidence: [], ...(quarantined ? { quarantine: { reason: "Flaky", expiresAt: "2027-01-01" } } : {}) });
        const tests = [t("WEB-001", "passed"), t("WEB-002", "passed"), t("WEB-003", "failed", true)];
        const r = { schemaVersion: 1, tool: { name: "ai-test", version: "0" }, generatedAt: "2026-12-24T00:00:00.000Z", mode: "replay", target: "http://shop.test", project: { name: "Shop" }, durationMs: 1, summary: summarize(tests), gate: { failOn: "high", failOnFailedValidation: true, passed: true, reasons: [], exitCode: 0 }, tests } as CiReport;
        // 3 ran: 2 passed, 1 quarantined.
        expect(renderMarkdown(r)).toContain("| Run | Passed | Findings | Could not validate | Quarantined | Not run |\n| ---: | ---: | ---: | ---: | ---: | ---: |\n| 3 | 2 | 0 | 0 | 1 | 0 |");
        expect(renderHtml(r)).toContain("<b>1</b>quarantined, not counted");
        // Without quarantined tests the table is as before.
        const clean = { ...r, tests: tests.slice(0, 2), summary: summarize(tests.slice(0, 2)) };
        expect(renderMarkdown(clean)).toContain("| Run | Passed | Findings | Could not validate | Not run |");
    });
});

describe("SARIF", () => {
    const test = (testId: string, reason: string): CiTest => ({ id: testId, testId, title: "Home page loads quickly", suite: "Performance", kind: "web", type: "performance", priority: "medium", outcome: "finding", validation: "NEEDS_REVIEW", severity: "medium", reason, category: "performance", durationMs: 1, attempts: 1, evidence: [] });
    const sarif = (t: CiTest) => {
        const r = { schemaVersion: 1, tool: { name: "ai-test", version: "0" }, generatedAt: "2026-12-24T00:00:00.000Z", mode: "replay", target: "http://shop.test", project: { name: "Shop" }, durationMs: 1, summary: { total: 1, passed: 0, findings: 1, failedValidation: 0, notRun: 0, bySeverity: { critical: 0, high: 0, medium: 1, low: 0 } }, gate: { failOn: "high", failOnFailedValidation: true, passed: true, reasons: [], exitCode: 0 }, tests: [t] } as CiReport;
        return JSON.parse(renderSarif(r, { fingerprint: (s) => s })).runs[0].results[0].partialFingerprints["aiTesting/v1"] as string;
    };
    it("one slow page keeps one alert across runs although its measured times change", () => {
        const a = sarif(test("WEB-001", "Page speed check failed: 1 measurement is over budget on this page (median of 3 fresh loads) - [medium] Main content appears after 3.2 s (aim for under 2.5 s)"));
        const b = sarif(test("WEB-001", "Page speed check failed: 1 measurement is over budget on this page (median of 3 fresh loads) - [medium] Main content appears after 3.47 s (aim for under 2.5 s)"));
        expect(a).toBe(b);
        expect(sarif(test("WEB-002", "Page speed check failed: 1 measurement is over budget on this page (median of 3 fresh loads) - [medium] Main content appears after 3.2 s (aim for under 2.5 s)"))).not.toBe(a);
        expect(sarif(test("WEB-001", "Page speed check failed: 1 measurement is over budget on this page (median of 3 fresh loads) - [medium] The page makes 120 requests (budget 80)"))).not.toBe(a);
    });
});
