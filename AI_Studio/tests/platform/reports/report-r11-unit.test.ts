/**
 * A report a manager reads (reports/compose.ts over the real section builders): the same problem from several runs is one problem with one
 * count, and a run that tested nothing says only that and why. Scripted outcomes; no database, no browser, no AI.
 */
import { describe, expect, it } from "vitest";
import { DETAILS_EXPIRED } from "../../../src/engine/retention/rules.js";
import { AGENT_OUTCOMES } from "../../../src/platform/agent-outcomes/index.js";
import type { SecurityOutcome } from "../../../src/platform/agent-outcomes/security.js";
import type { AgentOutcomeCtx } from "../../../src/platform/agent-outcomes/types.js";
import type { JobRow } from "../../../src/platform/repo.js";
import { claim, type AgentReport, type EvidenceRef, type ReportFinding } from "../../../src/platform/reports/agent-report.js";
import { renderAgentReportHtml } from "../../../src/platform/reports/agent-report-html.js";
import { analyse, themesOf } from "../../../src/platform/reports/analysis.js";
import { byPriority, composeAgentReport } from "../../../src/platform/reports/compose.js";
import { assertTraceable, type EvidenceIndex } from "../../../src/platform/reports/evidence.js";
import { REPORT_SECTIONS } from "../../../src/platform/reports/sections/index.js";

const job = (id: string, day: number, status: JobRow["status"] = "COMPLETED", error: string | null = null): JobRow =>
    ({ id, projectId: "p", applicationId: "a", status, options: {}, progress: {}, counters: {}, error, attempts: 1, cancelRequested: false, createdAt: `2026-11-${day}T08:00:00Z`, startedAt: `2026-11-${day}T08:00:00Z` }) as unknown as JobRow;

function index(runIds: string[]): EvidenceIndex {
    const refs = new Map<string, EvidenceRef>();
    const put = (id: string, kind: EvidenceRef["kind"], label: string, jobId: string) => {
        if (!refs.has(id)) refs.set(id, { id, kind, label, jobId, agentId: "security" });
        return refs.get(id)!;
    };
    return {
        runIds,
        refs: () => [...refs.values()],
        get: (id: string) => refs.get(id),
        request: (x: { testId: string; jobId: string; n: number; line: string }) => put(`req:${x.testId}:${x.n}`, "request", x.line, x.jobId),
        check: (x: { testId: string; jobId: string; key: string; label?: string }) => put(`check:${x.testId}:${x.key}`, "check", x.label ?? x.key, x.jobId),
        test: (x: { testId: string; jobId: string; label: string }) => put(`test:${x.testId}`, "test", x.label, x.jobId),
    } as unknown as EvidenceIndex;
}

async function report(runs: JobRow[], o: SecurityOutcome): Promise<AgentReport> {
    const ctx = { p: { repo: { getProject: () => ({ name: "Shop" }), getLatestApplicationPublic: () => ({ url: "https://shop.test/" }) } }, projectId: "p", agentId: "security", runs, appModel: async () => undefined } as unknown as AgentOutcomeCtx;
    return (await composeAgentReport(ctx, { now: new Date("2026-11-29T08:00:00Z"), strict: true }, {
        evidenceIndex: async () => index(runs.map((j) => j.id)),
        sections: REPORT_SECTIONS,
        analyse,
        assertTraceable,
        outcomes: { security: { outcome: async () => o, runOutcome: async () => o, headline: AGENT_OUTCOMES.security!.headline } },
    }))!;
}

/** Each run makes its own test of the same check, so an outcome can hold the one problem once per run. */
const checksOf = (jobId: string) =>
    [
        { testId: `${jobId}-1`, title: "Browser security headers are set (/)", area: "headers", result: "passed", problems: [], severity: null },
        { testId: `${jobId}-2`, title: "The server does not reveal software versions", area: "exposure", result: "problem", severity: "low", problems: [{ severity: "low", title: "The server tells visitors its software version", where: [], text: "The Server header reveals the software version, which helps attackers pick known exploits. Hide the version in the server settings." }] },
    ].map((c) => ({ testKey: c.testId, layer: "web", problemTitle: null, where: [], notAgain: null, reason: null, finding: null, requested: ["GET /"], jobId, dismissed: null, ...c }));
const twoRuns = { runs: 2, checks: [...checksOf("run-2"), ...checksOf("run-1")], findings: [], counts: { critical: 0, high: 0, medium: 0, low: 2, notVerified: 0 } } as unknown as SecurityOutcome;

describe("one problem seen in two runs", () => {
    it("is one problem everywhere: one finding, one count, one table row with the evidence of both runs", async () => {
        const r = await report([job("run-2", 27), job("run-1", 26)], twoRuns);
        expect(r.findings).toHaveLength(1);
        expect(r.summary.headline).toBe("1 problem needs attention (1 low).");
        // The outcome's own line ("2 low, 2 of 4 checks passed") counts each run's copy: never next to the report's count.
        expect(JSON.stringify(r.summary)).not.toContain("2 low");
        const risks = r.sections.find((s) => s.id === "security-risks")?.table?.rows ?? [];
        expect(risks).toHaveLength(1);
        expect(new Set(risks[0]!.evidence!.map((id) => r.evidence.find((e) => e.id === id)!.jobId))).toEqual(new Set(["run-1", "run-2"]));
    });

    it("is written once before the appendix, with what it means, what to do and how to see it again", async () => {
        const html = renderAgentReportHtml(await report([job("run-2", 27), job("run-1", 26)], twoRuns));
        const front = html.slice(html.indexOf("</style>"), html.indexOf('class="appendix"'));
        expect(front.match(/The Server header reveals the software version/g)).toHaveLength(1);
        // Its level is the badge, not a tag in front of the sentence.
        expect(front).not.toContain("[low]");
        expect(front).toContain("<strong>What to do:</strong> Hide the version in the server settings.");
        expect(front).toContain("How to see it again");
        expect(front).toContain("What was checked");
        expect(front).toContain("What was not checked, and why");
    });
});

describe("one problem several tests saw, grouped by its section", () => {
    const slow = (path: string) => ({ testId: `p${path}`, path, title: path, signedIn: false, verdict: "over", note: null, jobId: "run-1", metrics: [{ metric: "lcp", value: 3200, unit: "ms", budget: 2500, over: true }] });
    const o = { runs: 1, pages: ["/", "/search", "/cart"].map(slow), calls: [], load: [] };
    const withFindings = (testIds: string[]) => {
        const grouped: ReportFinding = { id: "perf:lcp", title: "Pages are slow to show their content", severity: "medium", severityBasis: null, impact: null, confidence: null, confidenceBasis: null, verified: false, ruleBased: true, stateLabel: null, affected: ["/", "/search"], claims: [], recommendation: null, reproduction: null, steps: [], evidence: ["run:run-1"], testIds };
        const builder = { objective: () => "", metrics: () => ({}), verdict: () => undefined, findings: () => [grouped], sections: () => [], limitations: () => [] };
        const ctx = { p: { repo: { getProject: () => ({ name: "Shop" }), getLatestApplicationPublic: () => ({ url: "https://shop.test/" }) } }, projectId: "p", agentId: "performance", runs: [job("run-1", 27)], appModel: async () => undefined } as unknown as AgentOutcomeCtx;
        return composeAgentReport(ctx, {}, { evidenceIndex: async () => index(["run-1"]), sections: { performance: builder } as never, outcomes: { performance: { outcome: async () => o, runOutcome: async () => o, headline: () => "" } } as never });
    };

    it("is one finding, and a test it does not name is still added", async () => {
        const all = (await withFindings(["p/", "p/search", "p/cart"]))!;
        expect(all.findings.map((f) => f.id)).toEqual(["perf:lcp"]);
        expect(all.summary.headline).toBe("1 problem needs attention (1 medium).");
        const two = (await withFindings(["p/", "p/search"]))!;
        expect(two.findings).toHaveLength(2);
        expect(two.findings.find((f) => f.id !== "perf:lcp")).toMatchObject({ testId: "p/cart", affected: ["/cart"] });
    });
});

describe("a run that tested nothing", () => {
    const empty = { runs: 1, checks: [], findings: [], counts: { critical: 0, high: 0, medium: 0, low: 0, notVerified: 0 } } as SecurityOutcome;
    it("says so and why, without a scope, tables or terms of checks that never ran", async () => {
        const r = await report([job("run-1", 27, "FAILED", "The application could not be reached")], empty);
        expect(r.summary).toMatchObject({ verdict: "incomplete", headline: "Nothing was tested, so this report says nothing about the application.", claims: [] });
        expect(r.limitations.map((c) => c.text)).toEqual(["Run 1 failed before any check had a result. It reported: The application could not be reached."]);
        expect(r.sections).toEqual([]);
        expect(r.glossary).toEqual([]);
    });

    it("does not quote the retention marker as what the run reported", async () => {
        const r = await report([job("run-1", 27, "FAILED", DETAILS_EXPIRED)], empty);
        expect(JSON.stringify(r)).not.toContain("Details expired");
        expect(r.limitations.map((c) => c.text)).toEqual(["Run 1 failed before any check had a result. Why is no longer known: the details of old runs are deleted. Run the agent again for a new result."]);
    });
});

describe("the order and the analysis", () => {
    const finding = (f: Partial<ReportFinding>): ReportFinding => ({ id: "f", title: "", severity: null, severityBasis: null, impact: null, confidence: null, confidenceBasis: null, verified: false, stateLabel: null, affected: [], claims: [], recommendation: null, reproduction: null, steps: [], evidence: [], ...f });
    it("a problem comes before one only to consider, however serious that one is", () => {
        const list = [finding({ id: "consider", severity: "high", toConsider: true }), finding({ id: "problem", severity: "low" })];
        expect(list.sort(byPriority).map((f) => f.id)).toEqual(["problem", "consider"]);
    });

    it("an API call answered without credentials is not called a wrong input the application accepted", () => {
        const open = finding({ title: "GET /orders: refuses a request without credentials", claims: [claim("fact", "API-002 expected HTTP 4xx from GET /orders; it answered HTTP 200.", ["e"])] });
        expect(themesOf(open)).not.toContain("validation");
        expect(themesOf(finding({ title: "POST /notes: rejects an empty title" }))).toContain("validation");
    });
});
