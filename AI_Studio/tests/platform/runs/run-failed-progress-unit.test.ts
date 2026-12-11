/**
 * Sheet rows 34.3 / 35.4 and 34.4 / 35.7: a run whose Create test scripts step failed never reads as 100% or "Running 100%", and its
 * failure names the step it stopped at, why, and what Retry keeps. The job shapes are production's failed UX and Responsive UI runs
 * (progress_json and status read on 2026-11-29): exploration and journeys done, generation failed, validation skipped.
 * Browser-free: npx vitest run -c vitest.fast.config.ts tests/platform/runs/run-failed-progress-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { failedStage, progressPercent, retryNote, runningLabel } from "../../../web/src/lib/labels.js";

const scriptsFailed = { discovery: "done", understanding: "done", planning: "done", generation: "failed", validation: "skipped" } as const;
const readingFailed = { discovery: "done", understanding: "failed", planning: "failed", generation: "pending", validation: "pending" } as const;
const counters = { pagesDiscovered: 2, journeysIdentified: 14 } as never;

describe("progress follows the real stage, not the end of the run", () => {
    it("a run that failed at Create test scripts is 3 of 5 stages, not 100%", () => {
        expect(progressPercent({ status: "FAILED", progress: scriptsFailed })).toBe(60);
        expect(progressPercent({ status: "FAILED", progress: readingFailed })).toBe(20);
    });
    it("while the run is still finishing after the failed step, its card does not say Running 100%", () => {
        expect(runningLabel({ status: "GENERATING", progress: scriptsFailed })).toBe("Running 60%");
    });
    it("a run whose stages are all done or skipped but whose status is not final never shows 100% (MM-LIVE B3)", () => {
        // tcg retry2 at PLANNING, a11yB at VALIDATING: every stage done or skipped, AI calls still going.
        const allDone = { discovery: "done", understanding: "done", planning: "done", generation: "skipped", validation: "done" } as const;
        expect(progressPercent({ status: "VALIDATING", progress: allDone })).toBe(99);
        expect(runningLabel({ status: "PLANNING", progress: allDone })).toBe("Running 99%");
    });
    it("a run that finished every stage is still 100%", () => {
        const all = { discovery: "done", understanding: "done", planning: "done", generation: "done", validation: "done" } as const;
        expect(progressPercent({ status: "COMPLETED", progress: all })).toBe(100);
        expect(progressPercent({ status: "PARTIALLY_COMPLETED", progress: { ...all, planning: "skipped" } })).toBe(100);
    });
});

describe("a failed run says where it stopped and what Retry keeps", () => {
    it("names the failed step in plain words", () => {
        expect(failedStage({ progress: scriptsFailed, counters })).toBe("Create test scripts");
        expect(failedStage({ progress: readingFailed, counters })).toBe("Identify user journeys");
        expect(failedStage({ progress: { ...scriptsFailed, generation: "done", validation: "done" }, counters })).toBeNull();
    });
    it("says Retry reuses the pages and journeys the server still keeps, and explores again when it keeps none", () => {
        expect(retryNote("reading")).toMatch(/pages it explored and the user journeys it found are reused, not explored again/);
        expect(retryNote("pages")).toMatch(/pages it explored are reused/);
        expect(retryNote("pages")).not.toMatch(/journeys/);
        expect(retryNote("start")).toMatch(/explores the application again/);
        expect(retryNote("start")).not.toMatch(/reused/);
        expect(retryNote(undefined)).not.toMatch(/reused|explores/);
    });
});

describe("a partly completed run says what was partial (MM-LIVE B14)", () => {
    it("names its tests without a clear result, never an empty reason", async () => {
        const { partialNote } = await import("../../../src/platform/runs/job-runner.js");
        // a11yB: 12 tests, 11 validated, 1 needs review, no stage error.
        expect(partialNote({ testsNeedingReview: 1, testsFailedValidation: 0 }, 12)).toBe("Not every one of its 12 tests has a clear result: 1 needs review.");
        expect(partialNote({ testsNeedingReview: 2, testsFailedValidation: 3 }, 9)).toBe("Not every one of its 9 tests has a clear result: 2 need review, 3 failed.");
    });
});
