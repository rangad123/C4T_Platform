/**
 * The accessibility rule-version stamp (knowledge-cache Phase 2, design §4): every generated audit names the axe-core release and the WCAG
 * tags it runs, so results of different rule versions are never compared as one; the stamp follows the installed axe-core.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { WCAG_TAGS } from "../src/engine/a11y/audit.js";
import { A11Y_RULESET, generateA11ySpecs } from "../src/engine/a11y/specs.js";
import { DSL_LIMITS } from "../src/engine/dsl/parser.js";
import type { AppModel } from "../src/engine/understanding/app-model.js";

describe("A11Y_RULESET", () => {
    it("names the installed axe-core version and the audited WCAG tags", () => {
        const pkg = createRequire(import.meta.url).resolve("axe-core/package.json");
        const version = (JSON.parse(fs.readFileSync(pkg, "utf8")) as { version: string }).version;
        expect(A11Y_RULESET).toBe(`axe-core@${version} wcag ${WCAG_TAGS.map((t) => t.replace(/^wcag/, "")).join(",")}`);
        // A generated test must still be writable as text: a tag is at most DSL_LIMITS.tag characters there.
        expect(A11Y_RULESET.length).toBeLessThanOrEqual(DSL_LIMITS.tag);
    });

    it("is on every generated accessibility spec, with every-rule runs too", () => {
        const model = { origin: "https://x.example", authentication: { loggedIn: false }, pages: [{ url: "https://x.example/", path: "/", title: "Home", type: "home", depth: 0, status: 200, forms: [] }] } as unknown as AppModel;
        for (const allRules of [false, true]) {
            const specs = generateA11ySpecs(model, { maxPages: 5, allRules });
            expect(specs.length).toBe(1);
            expect(specs[0]!.tags).toContain(A11Y_RULESET);
        }
    });
});

describe("which pages the per-page checks look at (MM-LIVE B8)", () => {
    it("a page whose scripts failed as it loaded is checked first, even one the crawl took for an error page", () => {
        const page = (path: string, type: string, consoleErrors: string[] = []) => ({ url: `https://x.example${path}`, path, title: path, type, depth: path === "/" ? 0 : 1, status: 200, forms: [], consoleErrors });
        const model = { origin: "https://x.example", authentication: { loggedIn: false }, pages: [page("/", "home"), page("/about", "content"), page("/broken", "error", ["Uncaught TypeError: x is undefined"]), page("/404", "error")] } as unknown as AppModel;
        expect(generateA11ySpecs(model, { maxPages: 5 }).map((s) => s.steps[0]!.action === "navigate" && s.steps[0]!.url)).toEqual(["/broken", "/", "/about"]);
    });
});
