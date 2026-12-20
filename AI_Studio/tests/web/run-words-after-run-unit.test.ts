/**
 * What the run pages say once a run is going or done (audit r4-walk2): a rule-based agent's run is never described as the AI's work, a
 * check of a run's findings is not "Exploring your application" or "Test suite ready", and a run whose tests did not all pass is not
 * "Something went wrong".
 */
import { describe, expect, it } from "vitest";
import { exploredWhat, exploringLine, foundBy } from "../../web/src/features/runs/run-text.js";
import { sourceText } from "../../web/src/features/runs/findings.js";
import { friendlyJobErrors, jobLabel } from "../../web/src/lib/labels.js";
import { jobHelp } from "../../web/src/lib/help.js";

describe("a rule-based agent's run (r4-walk2-2)", () => {
    it("says fixed rules, not the AI, for a run the server marks byRules", () => {
        expect(exploringLine(true)).not.toMatch(/\bAI is\b/);
        expect(exploringLine(true)).toContain("fixed rules");
        expect(exploredWhat(true, 6)).toBe("The app was explored and 6 tests made from fixed rules");
        expect(foundBy(true)).toBe("Found by fixed rules, not AI.");
        // A check with no stated source is the test's own (a rule's or a person's too), not "the AI's own expectation".
        expect(sourceText(null)).toBe("No stated source: the test’s own expectation");
    });
    it("still says the AI for an exploration that uses it", () => {
        expect(exploringLine(undefined)).toMatch(/^The AI is exploring the application/);
        expect(exploredWhat(undefined, 1)).toBe("The AI explored the app and created 1 test");
        expect(foundBy(undefined)).toBe("Found by the AI.");
    });
});

describe("a check of a run's findings (r4-walk2-4)", () => {
    it("is labelled as a run while it goes and when it ends", () => {
        expect(jobLabel({ status: "DISCOVERING", error: null, mode: "verify" }).label).toBe("Running tests");
        expect(jobLabel({ status: "COMPLETED", error: null, mode: "verify" }).label).toBe("Run finished");
        expect(jobLabel({ status: "PARTIALLY_COMPLETED", error: null, mode: "verify" }).label).toBe("Run finished, some tests need a look");
    });
});

describe("a run with a failing test (r4-walk2-3)", () => {
    it("is not called Something went wrong", () => {
        const [e] = friendlyJobErrors("Not every one of its 3 tests has a clear result: 1 failed.");
        expect(e).toEqual({ title: "Some tests need a look", body: "Not every one of its 3 tests has a clear result: 1 failed." });
        expect(friendlyJobErrors("Not every one of its 1 test has a clear result: 1 needs review.")[0]!.title).toBe("Some tests need a look");
    });
});

describe("a rule-based run that ran every check and found problems (owner decision 44)", () => {
    const job = { status: "PARTIALLY_COMPLETED" as const, error: "Every test ran and gave a result: 1 of 6 found a problem.", mode: "generate" as const };
    it("is completed with problems in the runs list, and its page shows no partial note", () => {
        expect(jobLabel(job)).toEqual({ label: "Completed, found problems", tone: "warning" });
        expect(jobHelp(job)).toBe("Every test ran and gave a result; some found a problem, listed on the run's page.");
        expect(friendlyJobErrors(job.error)).toEqual([]);
    });
    it("keeps the partial words for a run with a check that has no result", () => {
        expect(jobLabel({ ...job, error: "Not every one of its 6 tests has a clear result: 1 failed." }).label).toBe("Ready, some tests need a look");
    });
});
