/**
 * A text check whose element is found by the very text it expects says only that the page shows that text, and a page may show it in
 * more than one place: r4 bench-shop WEB-044 checked getByText("$81.50") for the subtotal, and on the fixed shop the total was $81.50
 * as well (free shipping), so the saved test failed there on Playwright's one-element rule, not on the shop. Rendering only (no browser).
 */
import { describe, expect, it } from "vitest";
import { renderScript } from "../../../src/engine/generators/index.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";

const ctx = { baseUrl: "http://127.0.0.1:5999" };
const render = (step: object) => renderScript(TestSpecSchema.parse({ testId: "WEB-044", title: "Subtotal", kind: "web", steps: [{ action: "navigate", url: "/cart" }, step] }), "playwright", ctx).content;

describe("a check that the page shows a text", () => {
    it("reads the first element that shows it; a check of an element found by another text keeps the one-element rule", () => {
        expect(render({ action: "assert", check: "exactText", locator: { by: "text", value: "$81.50" }, expected: "$81.50" })).toMatch(/getByText\("\$81\.50"\)\.first\(\)[^\n]*\)\.toHaveText\("\$81\.50"\)/);
        expect(render({ action: "assert", check: "text", locator: { by: "text", value: "Add a delivery address first." }, expected: "Add a delivery address first." })).toContain('getByText("Add a delivery address first.").first()');
        expect(render({ action: "assert", check: "exactText", locator: { by: "text", value: "Subtotal" }, expected: "$81.50" })).toContain('await expect(page.getByText("Subtotal")).toHaveText("$81.50");');
    });
});
