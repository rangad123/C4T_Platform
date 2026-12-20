/**
 * Playwright 1.65 says a missing element on an "Error: element(s) not found" line of its own, not in "Received:". The failing test's page
 * showed "Expected visible" and no Got, so the developer could not tell what the page had (audit r4-walk2-5).
 */
import { expect, it } from "vitest";
import { failureFacts } from "../../../src/engine/evidence/failure-facts.js";

it("reads an element that was not there from Playwright 1.65's own line", () => {
    const err = "Error: expect(locator).toBeVisible() failed\n\nLocator: getByText('Coffee Grinder')\nExpected: visible\nTimeout: 8000ms\nError: element(s) not found\n\nCall log:\n  - waiting for getByText('Coffee Grinder')\n";
    expect(failureFacts(err)).toEqual({ expected: "visible", actual: "not found on the page" });
    // A failure that names nothing missing keeps no Got.
    expect(failureFacts("Error: expect(locator).toBeVisible() failed\n\nExpected: visible\nTimeout: 8000ms\n")).toEqual({ expected: "visible" });
});
