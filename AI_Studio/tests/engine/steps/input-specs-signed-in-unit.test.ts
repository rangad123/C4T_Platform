/**
 * Input-handling checks of a page behind a sign-in (quality round 2026-12-11, explore-3): a visitor is sent to the sign-in page, whose form
 * the check skips, so without a "still on the page" step the run passed without trying a form. With it, the run says "Not checked: needs
 * a sign-in". Fields outside any <form> get no input-handling check: it sends a <form>, and would pass without trying them. No browser.
 */
import { describe, expect, it } from "vitest";
import { notReachedReason } from "../../../src/engine/a11y/specs.js";
import { FORMLESS_ID } from "../../../src/engine/discovery/snapshot.js";
import { generateInputSpecs } from "../../../src/engine/inputs/specs.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

const BASE = "http://app.test";
const search = { purpose: "search", method: "get", fields: [{ type: "search", name: "q", required: false }] };
const page = (path: string, forms: unknown[]) => ({ url: BASE + path, path, title: path, type: "form", depth: 1, status: 200, headings: [], forms, components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] });
const model = (pages: unknown[]) => ({ origin: BASE, authentication: { loggedIn: true, required: true, mechanisms: [] }, pages }) as never;

describe("input-handling checks of signed-in pages", () => {
    it("check that the page was not left for the sign-in page before trying its forms", () => {
        const [spec] = generateInputSpecs(model([page("/projects/new", [search])]), { maxPages: 5, allowMutating: false });
        expect(spec!.steps.map((s) => s.action === "assert" ? s.check : s.action)).toEqual(["navigate", "wait", "urlPattern", "inputHandling"]);
        // A run sent to the sign-in page fails at that step, and is reported as not checked rather than passed.
        const run = { status: "failed", steps: [{ index: 0, status: "passed" }, { index: 1, status: "passed" }, { index: 2, status: "failed", error: "url" }] } as unknown as ScriptRun;
        expect(notReachedReason({ ...spec!, testId: "WEB-1" } as never, run)).toMatch(/^Not checked: needs a sign-in/);
    });

    it("a page whose only form is fields outside a <form> element gets no input-handling check", () => {
        const loose = { id: FORMLESS_ID, purpose: "other", method: "post", fields: [{ type: "email", name: "email", required: true }] };
        expect(generateInputSpecs(model([page("/settings", [loose])]), { maxPages: 5, allowMutating: true })).toEqual([]);
    });

    it("a page whose only form opens from a button gets no input-handling check (the check loads the page with it closed)", () => {
        const drawer = { ...search, openedBy: "Search" };
        expect(generateInputSpecs(model([page("/products", [drawer])]), { maxPages: 5, allowMutating: true })).toEqual([]);
    });
});
