/** Round 5, generation lane: repairs that must not swap in an opposite control, covered controls that are not test faults, long cases that keep their last checks. */
import { describe, expect, it } from "vitest";
import { nameSimilarity } from "../../../src/engine/healing/similarity.js";
import { testStepFault } from "../../../src/engine/validation/test-fault.js";
import { caseDescription } from "../../../src/platform/cases/scripts.js";
import { PLAIN_MAX_LENGTH } from "../../../src/engine/authoring/describe.js";
import { applyLocator, sameLocator } from "../../../src/engine/healing/apply.js";
import { eligibility } from "../../../src/engine/healing/failure.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

describe("a repair never swaps in the opposite control", () => {
    it.each([
        ["Activate account", "Deactivate account"],
        ["Sort ascending", "Sort descending"],
        ["Archive item", "Unarchive item"],
        ["Connect account", "Disconnect account"],
    ])("%s is not %s", (a, b) => {
        expect(nameSimilarity(a, b).score).toBe(0);
    });
    it("still treats a plural and a synonym as the same control", () => {
        expect(nameSimilarity("Submit order", "Submit orders").score).toBeGreaterThan(0.75);
        expect(nameSimilarity("Add to cart", "Add to basket").kind).toBe("synonym");
    });
});

describe("a covered element is the application's state, not a test fault", () => {
    const failed = (error: string) => ({ status: "failed", error, steps: [{ index: 0, title: "Click Pay", status: "failed", error }] }) as unknown as ScriptRun;
    const covered = `Error: locator.click: Test timeout of 30000ms exceeded.
Call log:
  - waiting for getByRole('button', { name: 'Pay' })
    - locator resolved to <button class="x">Pay</button>
  - attempting click action
    - element is visible, enabled and stable
    - <div class="modal">Cookie notice</div> intercepts pointer events
  - retrying click action`;
    it("does not call a button that is there but covered a test to fix", () => {
        expect(testStepFault(failed(covered), { action: "click" } as never)).toBeUndefined();
    });
    it("still calls a button that is not there a test to fix", () => {
        const missing = "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })";
        expect(testStepFault(failed(missing), { action: "click" } as never)).toContain("needs fixing");
    });
});

describe("a long written case keeps its last steps and its own expected results", () => {
    it("shortens every line instead of cutting the end off", () => {
        const steps = Array.from({ length: 12 }, (_, i) => ({ action: `Step ${i + 1}: ${"do the thing ".repeat(8)}`, expected: `Result ${i + 1} shows ${"details ".repeat(14)}` }));
        const text = caseDescription({ title: "Checkout with a saved card", steps, expected: "The order confirmation shows the order number" });
        expect(text.length).toBeLessThanOrEqual(PLAIN_MAX_LENGTH);
        expect(text).toContain("12. Step 12");
        expect(text).toContain("Check that The order confirmation shows the order number");
    });
    it("never shortens the test data, so the script uses the exact value", () => {
        const steps = Array.from({ length: 12 }, (_, i) => ({ action: `Step ${i + 1}: ${"do the thing ".repeat(8)}`, expected: `Result ${i + 1} shows ${"details ".repeat(14)}` }));
        const value = "a".repeat(256);
        const text = caseDescription({ title: "Name at the 256-character limit", steps, testData: [{ field: "Name", kind: "boundary", value, missing: false }] });
        expect(text).toContain(value);
        expect(text.length).toBeLessThanOrEqual(PLAIN_MAX_LENGTH);
    });
    it("leaves a short case exactly as written", () => {
        const text = caseDescription({ title: "Log in", steps: [{ action: "Open /login", expected: "the form shows" }] });
        expect(text).toBe("Log in\n1. Open /login\nCheck that the form shows");
    });
});

describe("a repair never moves a step out of its row or container", () => {
    const MISSING = "locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Delete' }).filter({ hasText: 'Alice' })";
    const scoped = { by: "role", role: "button", value: "Delete", filter: { hasText: "Alice" } };
    const spec = (locator: unknown) => TestSpecSchema.parse({ testId: "WEB-001", title: "Delete a user", kind: "web", steps: [{ action: "navigate", url: "/" }, { action: "click", locator }], source: { origin: "imported" } });
    const run: ScriptRun = { testId: "WEB-001", status: "failed", durationMs: 1, failedStepIndex: 1, steps: [{ index: 1, title: "x", status: "failed", error: MISSING }], artifacts: [], responses: [] } as unknown as ScriptRun;
    it("is not offered for a step that names its row", () => {
        expect(eligibility(spec(scoped), run).ok).toBe(false);
        expect(eligibility(spec({ by: "role", role: "button", value: "Delete" }), run).ok).toBe(true);
    });
    it("treats a locator with another row as a different locator, so a stale suggestion is refused", () => {
        const other = { ...scoped, filter: { hasText: "Bob" } };
        expect(sameLocator(scoped as never, other as never)).toBe(false);
        expect(applyLocator(spec(other), 1, scoped as never, { by: "testId", value: "x" }).ok).toBe(false);
    });
});
