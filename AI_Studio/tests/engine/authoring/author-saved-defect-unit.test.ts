/**
 * What a saved defect test keeps (r4-bshop-2, -3), from the Claude Haiku 5.5 bench-shop trial of 2026-12-19 (r4/r4-bshop): the steps and
 * the writer's reports below are the trial's own (WEB-054, WEB-056).
 * - A passing check of an amount the defect report names pins the value the page showed while the bug was there, so the saved test
 *   still fails once the bug is fixed: it is left out; the failing check of the right amount stays the test.
 * - A role locator named by what can only be its text (a term, definition or banner) matches nothing on any app.
 */
import { describe, expect, it } from "vitest";
import type { Step } from "../../../src/engine/spec/schema.js";
import { namedByText, withoutReportedAmounts } from "../../../src/engine/web/author.js";

const WEB_054_REPORT =
    'S-049: Registered a new account, added Trail Mug (qty 1) and Water Bottle (qty 2). Applied "  save10 " (padded, lower-case). The code was accepted and the discount line reads "Discount (SAVE10)" (expected 1 and 3 pass). However, the discount is −$1.25, which is 10% of the $12.50 Trail Mug line only. The cart\'s own lines total $48.50 (12.50 + 36.00), but the Subtotal shows $30.50 (it ignores the quantity of 2), and the Total shows $35.50, which does not subtract the discount. Expected 2 (discount = 10% of subtotal, −$4.85 on $48.50, or −$3.05 on the displayed $30.50) is not met. Subtotal, discount and total are inconsistent with each other and with the line totals, even after a page reload.';
/** WEB-054 steps 14-17, recorded before its captured check (step 18, getByRole definition "−$4.85"). */
const WEB_054_STEPS: Step[] = [
    { action: "fill", locator: { by: "label", value: "Discount code" }, value: "  save10 ", description: "Enter padded lower-case code" },
    { action: "click", locator: { by: "role", role: "button", value: "Apply", exact: true }, description: "Apply the discount code" },
    { action: "assert", check: "visible", locator: { by: "text", value: "Discount (SAVE10)" }, source: "expected:1", description: "Discount line shows SAVE10 name" },
    { action: "assert", check: "visible", locator: { by: "text", value: "−$1.25" }, source: "expected:3", description: "Padded lower-case code accepted and discount applied" },
];

const WEB_056_REPORT =
    "Setup: registered a new account, signed in, added Trail Mug (x1) and Desk Lamp (x2) (subtotal $47.00), applied SAVE10. Refusal: entering NOTAREALCODE shows 'That code is not valid.' (HTTP 400) as expected (expected 1 passes). Defect: the SAVE10 discount is not kept. In the page session the discount line stayed visible right after the refusal, but after reloading /cart the 'Discount (SAVE10)' line is gone and the discount shows $0.00, so the refused code cleared the applied code (rule R-af51df50ad99 violated; expected 2 fails). Reproduced twice. Also, the SAVE10 amount shown is −$1.25, which is 10% of the Trail Mug line only, not 10% of the $47.00 subtotal (expected $4.70), contrary to rule R-98f581da99f2. Note: the cart page text is unrelated to the scenario's test data.";
/** WEB-056 steps 16-29, recorded before its captured check (step 30, "Discount (SAVE10)" visible after a reload). */
const WEB_056_STEPS: Step[] = [
    { action: "click", locator: { by: "role", role: "button", value: "Apply", exact: true }, description: 'Click button "Apply"' },
    { action: "assert", check: "visible", locator: { by: "text", value: "That code is not valid." }, source: "expected:1", description: "" },
    { action: "assert", check: "text", locator: { by: "text", value: "Discount (SAVE10)" }, expected: "SAVE10", source: "expected:2", description: "" },
    { action: "assert", check: "exactText", locator: { by: "text", value: "−$1.25" }, expected: "−$1.25", source: "expected:2", description: "" },
    { action: "navigate", url: "/cart", description: "Open /cart" },
    { action: "fill", locator: { by: "label", value: "Discount code" }, value: "SAVE10", description: "" },
    { action: "click", locator: { by: "role", role: "button", value: "Apply", exact: true }, description: "" },
    { action: "navigate", url: "/cart", description: "Open /cart" },
    { action: "fill", locator: { by: "label", value: "Discount code" }, value: "NOTAREALCODE", description: "" },
    { action: "click", locator: { by: "role", role: "button", value: "Apply", exact: true }, description: "" },
    { action: "assert", check: "visible", locator: { by: "text", value: "That code is not valid." }, source: "expected:1", description: "" },
    { action: "assert", check: "visible", locator: { by: "text", value: "Discount (SAVE10)" }, source: "expected:2", description: "" },
    { action: "assert", check: "exactText", locator: { by: "text", value: "−$1.25" }, expected: "−$1.25", source: "expected:2", description: "" },
    { action: "navigate", url: "/cart", description: "Open /cart" },
];

const checked = (steps: Step[]) => steps.flatMap((s) => (s.action === "assert" ? [`${s.check} ${s.locator?.value}`] : []));

describe("a saved defect test does not pin the wrong value it reports (r4-bshop-2)", () => {
    it("WEB-054: the check of the −$1.25 discount (10% of the first line only) is left out; the other steps stay", () => {
        const kept = withoutReportedAmounts(WEB_054_STEPS, WEB_054_REPORT);
        expect(checked(kept)).toEqual(["visible Discount (SAVE10)"]);
        expect(kept.filter((s) => s.action !== "assert")).toEqual(WEB_054_STEPS.filter((s) => s.action !== "assert"));
    });

    it("WEB-056: both checks of −$1.25 are left out; the refusal message and the discount line stay", () => {
        const kept = withoutReportedAmounts(WEB_056_STEPS, WEB_056_REPORT);
        expect(checked(kept)).toEqual(["visible That code is not valid.", "text Discount (SAVE10)", "visible That code is not valid.", "visible Discount (SAVE10)"]);
        expect(kept).toHaveLength(WEB_056_STEPS.length - 2);
    });

    it("a report that names no amount leaves every check; a quantity is no amount", () => {
        expect(withoutReportedAmounts(WEB_054_STEPS, "The discount line is missing after a reload.")).toEqual(WEB_054_STEPS);
        const qty: Step = { action: "assert", check: "value", locator: { by: "label", value: "Quantity" }, expected: "2", description: "" };
        expect(withoutReportedAmounts([qty], "Water Bottle (qty 2) costs $36.00")).toEqual([qty]);
    });
});

describe("a role named by its text (r4-bshop-3)", () => {
    it("term, definition and banner take no name from their text; headings, buttons, rows and labelled fields do", () => {
        // The trial's saved checks: WEB-024 term "Total", WEB-054 definition "−$4.85", WEB-014 banner "Ravi Novak qa…".
        for (const role of ["term", "definition", "banner", "main"]) expect(namedByText({ by: "role", role, value: "Total" })).toBe(true);
        for (const role of ["heading", "button", "row", "cell", "textbox", "spinbutton"]) expect(namedByText({ by: "role", role, value: "Total" })).toBe(false);
        // Without a name, or not a role locator: nothing to judge.
        expect(namedByText({ by: "role", role: "term" })).toBe(false);
        expect(namedByText({ by: "text", value: "Total" })).toBe(false);
    });
});
