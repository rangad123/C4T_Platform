/**
 * Quality round 6, lane reports: a pass rate never reads 100% beside a failure (nor 0% beside a pass), a sequence's "at least N%"
 * check is decided on the exact share, the report's trend says the stored rates, and a one-second timeout reads "1 second". Pure.
 */
import { describe, expect, it } from "vitest";
import { evaluateCondition, type Facts } from "../../../src/engine/runbook/flow.js";
import { describeRun, passRate, percent1 } from "../../../src/engine/summary/pass-rate.js";
import { renderReportHtml, type ProjectReportData } from "../../../src/platform/reports/project-report.js";
import { plainWords } from "../../../src/platform/reports/writing.js";

describe("a pass rate says 100% only when every test passed, and 0% only when none did", () => {
    it("1999 of 2000 is 99.9, 1 of 3000 is 0.1, the whole and none stay 100 and 0", () => {
        expect(passRate(1999, 2000)).toBe(99.9);
        expect(passRate(1, 3000)).toBe(0.1);
        expect(passRate(2000, 2000)).toBe(100);
        expect(passRate(0, 2000)).toBe(0);
        expect(passRate(249, 250)).toBe(99.6);
        expect(passRate(0, 0)).toBeNull();
        expect(describeRun({ passed: 1999, findings: 1, failed: 0 }).passRate).toBe(99.9);
    });

    it("an average of runs that had a failure is below 100", () => {
        // Ten runs, one at 99.6: the mean is 99.96, which one decimal would print as 100.
        expect(percent1((9 * 100 + 99.6) / 10)).toBe(99.9);
        expect(percent1(100)).toBe(100);
    });
});

describe("a sequence's pass-rate check is decided on the exact share", () => {
    const facts = (passed: number, total: number): Facts => ({ hasRun: true, jobError: null, total, passed, failed: total - passed, highSeverity: 0, apiBreaking: 0, readiness: null });

    it("1999 of 2000 does not meet at least 100%; 57 of 100 meets at least 57%", () => {
        expect(evaluateCondition({ check: "passRate", atLeast: 100 }, facts(1999, 2000)).passed).toBe(false);
        expect(evaluateCondition({ check: "passRate", atLeast: 100 }, facts(2000, 2000)).passed).toBe(true);
        expect(evaluateCondition({ check: "passRate", atLeast: 57 }, facts(57, 100)).passed).toBe(true);
        // 99.96% passed: it meets 99.95 although it is shown with one decimal.
        expect(evaluateCondition({ check: "passRate", atLeast: 99.95 }, facts(2499, 2500)).passed).toBe(true);
        expect(evaluateCondition({ check: "passRate", atLeast: 99.95 }, facts(1998, 2000)).passed).toBe(false);
    });
});

const reportData = (over: Partial<ProjectReportData>): ProjectReportData => ({
    projectName: "Shop",
    application: null,
    generatedAt: "2026-01-01T00:00:00.000Z",
    total: 250,
    counts: { validated: 249, needsReview: 1, failed: 0, notRun: 0 },
    passRate: 99.6,
    ran: 250,
    bySeverity: { critical: 0, high: 0, medium: 1, low: 0 },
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

describe("the project report's trend says the rates it draws", () => {
    it("two runs at 99.6 read 99.6%, not 100%", () => {
        const html = renderReportHtml(reportData({ trend: [{ at: "2026-01-01T00:00:00.000Z", passRate: 99.6 }, { at: "2026-01-02T00:00:00.000Z", passRate: 99.6 }] }));
        expect(html).toContain('aria-label="Pass rate over the last 2 runs, from 99.6% to 99.6%"');
    });
});

describe("plain words for a timeout", () => {
    it("one second is singular", () => {
        expect(plainWords("TimeoutError: locator.click: Timeout 1000ms exceeded.")).toBe("the click did not finish within 1 second.");
        expect(plainWords("Timeout 2500ms exceeded.")).toBe("nothing happened within 2.5 seconds.");
    });
});
