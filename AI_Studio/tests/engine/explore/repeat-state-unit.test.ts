/**
 * The repeat guard of an objective pursuit (orchestrator.ts actionTracker, explore/loop.ts): "Next page" on page 2 and on page 3 of a list,
 * or "Next" on step 2 and step 3 of a wizard at one address, are new states, so the pursuit goes on; the same action on an unchanged page
 * is still the same state (quality round 2026-12-11, explore-8). No browser, no AI.
 */
import { describe, expect, it } from "vitest";
import { actionTracker } from "../../../src/engine/orchestrator.js";
import { outlineDigest } from "../../../src/engine/explore/state.js";
import { coverageOf } from "../../../src/engine/explore/coverage.js";

const next = (url: string, outline?: string) => ({ tool: "click", args: { target: { by: "role", value: "button", name: "Next" } }, target: 'button "Next" @n1', url, ...(outline ? { outline } : {}) });
const check = (url: string, outline?: string) => ({ tool: "assert", args: { check: "text", expected: "Products" }, url, read: true, ...(outline ? { outline } : {}) });

/** The loop's own key of an action: [state, action]; a key seen before is refused. */
function keys(steps: Array<ReturnType<typeof next> | ReturnType<typeof check>>): string[] {
    const t = actionTracker(steps[0]!.url);
    return steps.map((a) => {
        const v = t.before(a);
        t.after({ tool: a.tool, args: a.args, ok: true, url: a.url, read: v.read });
        return JSON.stringify([v.state, v.action]);
    });
}

describe("the repeat guard", () => {
    it("a paged list: every Next and every check after it is new while the page number changes", () => {
        const pages = [1, 2, 3, 4].map((n) => `http://shop.test/products?page=${n}`);
        const k = keys(pages.flatMap((u) => [next(u), check(u)]));
        expect(new Set(k).size).toBe(k.length);
    });

    it("a wizard at one address: Next is new when the page's outline changed", () => {
        const u = "http://shop.test/checkout";
        const step = (h: string) => outlineDigest(`- heading "${h}" [level=1]\n- button "Next"`);
        const k = keys([next(u, step("Shipping")), next(u, step("Payment")), next(u, step("Review"))]);
        expect(new Set(k).size).toBe(3);
    });

    it("the same action on an unchanged page is still a repeat", () => {
        const u = "http://shop.test/products?page=2";
        const same = outlineDigest(`- heading "Products" [level=1]\n- button "Next"`);
        const k = keys([next(u, same), next(u, same), next(u, same)]);
        expect(k[2]).toBe(k[1]);
    });

    it("coverage still reads each state's page: clicks on /products and /products?page=2 exercise /products", () => {
        const t = actionTracker("http://shop.test/products");
        const outline = outlineDigest(`- heading "Products" [level=1]\n- button "Next"`);
        const actionLog = ["http://shop.test/products", "http://shop.test/products?page=2"].map((u, i) => {
            const v = t.before(next(u, outline));
            t.after({ tool: "click", args: {}, ok: true, url: u });
            return { seq: i + 1, objectiveId: "O-1", state: v.state, action: v.action, atMs: i, result: "performed" as const };
        });
        const c = coverageOf({ model: { pages: [{ id: "P-products", path: "/products", elements: [] }] }, objectives: [], outcomes: [], actionLog });
        expect(c.pages.exercised).toBe(1);
        expect(c.pages.notExercised).toEqual([]);
        // An address with query names is a page pattern of its own, as before the outline came in.
        expect(c.pages.unknown).toEqual(["/products?page"]);
        expect(c.states).toBe(2);
    });
});
