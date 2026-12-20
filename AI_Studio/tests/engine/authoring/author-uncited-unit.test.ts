/**
 * Which expected results the test writer is asked once to assert with their source (quality round 3 review, explore-author 4): a saved
 * test is linked to a requirement only through an assert citing the expected result that names it (toSpec), so a planned scenario's
 * result naming a requirement is pushed back too, not only a workflow's end states. No browser, no model.
 */
import { describe, expect, it } from "vitest";
import type { Step } from "../../../src/engine/spec/schema.js";
import { uncitedExpected } from "../../../src/engine/web/author.js";

const urlAssert = (source?: string): Step => ({ action: "assert", check: "url", expected: "/dashboard", ...(source ? { source } : {}) }) as Step;

describe("expected results pushed back for a missing source", () => {
    const planned = { expectedResults: ["The dashboard opens (requirement 1.1)", "A welcome banner is shown"], requirements: ["1.1"] };

    it("a planned scenario's result that names one of its requirements, asserted without a source", () => {
        expect(uncitedExpected([urlAssert()], planned)).toEqual([1]);
        expect(uncitedExpected([urlAssert("expected:1")], planned)).toEqual([]);
    });

    it("a planned scenario without requirements is not pushed back", () => {
        expect(uncitedExpected([urlAssert()], { ...planned, requirements: [] })).toEqual([]);
    });

    it("every end state of a workflow with several", () => {
        expect(uncitedExpected([urlAssert("expected:1")], { ...planned, requirements: [], objective: { goal: "Finish onboarding" } as never })).toEqual([2]);
    });
});
