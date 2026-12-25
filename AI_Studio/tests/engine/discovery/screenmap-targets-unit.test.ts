/** The screen map's unvisited links name the page each one leads to, also when sibling pages are one screen (round 8). */
import { describe, expect, it } from "vitest";
import { buildScreenMap, uncoveredTransitions } from "../../../src/engine/screenmap/map.js";
import type { PageModel } from "../../../src/engine/understanding/app-model.js";

const O = "http://app.test";
const page = (path: string, heading: string, type: PageModel["type"] = "content"): PageModel => ({
    url: O + path, path, title: heading, type, depth: 1, status: 200, headings: [heading], forms: [],
    components: [{ role: "link", name: "Home", locatorHint: "" }], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [],
});
const T = (from: string, to: string, label: string) => ({ from: O + from, to: O + to, label, via: "link" as const });

describe("links between screens", () => {
    it("names the page a link leads to, not the first page of the screen it joins", () => {
        const pages = [page("/admin", "Admin"), page("/admin/users", "Users", "listing"), page("/admin/orders", "Orders", "listing")];
        const map = buildScreenMap({ pages, transitions: [T("/admin", "/admin/users", "Users"), T("/admin", "/admin/orders", "Orders")] });
        expect(map.screens.map((s) => s.key).sort()).toEqual(["/admin", "/admin/{slug}"]);
        const gaps = uncoveredTransitions(map, [{ startPath: "/admin", title: "Admin home", description: "", preconditions: [], expectedResults: [] }], O);
        expect(gaps.map((g) => g.label)).toEqual(['transition on /admin: "Users" leads to /admin/users', 'transition on /admin: "Orders" leads to /admin/orders']);
    });

    it("a scenario that names the page a link leads to covers that link only", () => {
        const pages = [page("/admin", "Admin"), page("/admin/users", "Users", "listing"), page("/admin/orders", "Orders", "listing")];
        const map = buildScreenMap({ pages, transitions: [T("/admin", "/admin/users", "Members"), T("/admin", "/admin/orders", "Sales")] });
        const gaps = uncoveredTransitions(map, [{ startPath: "/admin", title: "Open /admin/orders", description: "", preconditions: [], expectedResults: [] }], O);
        expect(gaps.map((g) => g.label)).toEqual(['transition on /admin: "Members" leads to /admin/users']);
    });

    it("keeps the heading of a page that is a screen of its own", () => {
        const map = buildScreenMap({ pages: [page("/", "Home"), page("/apply", "Apply")], transitions: [T("/", "/apply", "Apply now")] });
        expect(uncoveredTransitions(map, [{ startPath: "/", title: "x", description: "", preconditions: [], expectedResults: [] }], O).map((g) => g.label)).toEqual(['transition on /: "Apply now" leads to /apply ("Apply")']);
    });
});
