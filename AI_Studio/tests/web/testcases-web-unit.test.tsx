/**
 * What the Test Case Generation page shows, without a browser (web/src/features/outcome/CaseOutcome.tsx): the result in one sentence, what
 * a person must look at, each test case once under its page, the pages without any, and only what a person can add to get better ones.
 *
 * A .tsx file: it imports the screen itself, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CaseOutcome as Outcome, CaseOutcomeCase } from "../../src/platform/cases/outcome-types.js";
import { CaseOutcome } from "../../web/src/features/outcome/CaseOutcome.js";
import { alikeTogether } from "../../web/src/features/outcome/outcome.js";

const DROPPED = "111 items were dropped: 69 quotes are not in the text at the lines cited, 39 quotes are too short, 3 entities are not named in the lines cited.";
const NO_API = "No API description: 1 observed endpoint has no response schema. Add the OpenAPI document to fill them in.";
const NO_REQS = "No requirements document: rules are inferred only, and none is expected behaviour until a person confirms it.";
const kase = (id: string, page: string, over: Partial<CaseOutcomeCase> = {}): CaseOutcomeCase => ({ id, title: `Case ${id}`, type: "automated", priority: "medium", page, preconditions: [], steps: [{ action: "Press Pay", expected: "The order is placed" }], expected: [], requirement: "", flags: [], ...over });
const node = (path: string, title: string) => ({ node: path, parent: path === "/" ? null : "/", page: path, title, cases: 0 });
const base: Outcome = {
    caseAgent: true,
    runs: [{ jobId: "j1", startedAt: "2026-11-27T10:00:00Z", status: "completed", addedPages: 4, addedCases: 3 }],
    pages: [],
    tree: [node("/", "Home"), node("/products", "Products"), node("/products?category=books", "Products"), node("/about", "About us")],
    cases: [kase("TC-001", "/"), kase("TC-002", "/products", { priority: "low" }), kase("TC-003", "/products", { priority: "critical", flags: ["No execution steps"] })],
    notOpened: 0,
    missing: [NO_API, NO_REQS, DROPPED],
};
const html = (over: Partial<Outcome> = {}) => renderToStaticMarkup(createElement(CaseOutcome, { outcome: { ...base, ...over }, projectId: "p1", downloadHref: "/wb" }));
/** The markup of one part, from its data-testid to the next part's. */
const part = (h: string, id: string) => h.split(`data-testid="${id}"`)[1]?.split('data-testid="outcome-')[0] ?? "";

describe("the Test Case Generation page", () => {
    it("starts with the result in one sentence and who can do the cases, never 'Automated' as if a script existed", () => {
        const h = html();
        expect(h).toMatch(/<h3[^>]*>3 test cases for 4 pages<\/h3>/);
        expect(part(h, "outcome-summary")).toContain("2 of the 4 pages have test cases of their own. A tool can run all of them. This agent only writes them: nothing was run.");
        expect(h).not.toMatch(/>Automated</);
    });

    it("lists each case once, under its page, critical first, closed", () => {
        const h = html();
        expect(h.match(/data-testid="case-group"/g)).toHaveLength(2);
        expect(h.match(/data-testid="case-row"/g)).toHaveLength(3);
        expect(h.indexOf("Case TC-003")).toBeLessThan(h.indexOf("Case TC-002"));
        expect(h).toContain("/products · 2 test cases · 1 critical · 1 needs a look");
        expect(h).not.toMatch(/<details[^>]* open/);
    });

    it("says first what a person must look at, with the cases named by what they lack; nothing when there is nothing", () => {
        const h = html({ notOpened: 1, notOpenedPaths: ["/broken"], uncovered: [{ ref: "REQ-4", title: "Wish list" }] });
        const first = h.slice(h.indexOf('data-testid="outcome-first"'), h.indexOf('data-testid="outcome-cases"'));
        expect(first).toContain("Look at these first (3)");
        expect(first).toContain("1 test case needs a look");
        expect(first).toContain("No execution steps: TC-003");
        expect(first).toContain("1 requirement has no test case");
        expect(first).toContain("1 address could not be opened");
        expect(first).toContain("/broken");
        expect(html({ cases: [kase("TC-001", "/")] })).not.toContain("Look at these first");
    });

    it("marks two alike cases on both rows and leads to the other; on a run's page that lacks the other, by a link", () => {
        const pair = [kase("TC-001", "/", { maybeSame: ["TC-001-2"] }), kase("TC-001-2", "/", { maybeSame: ["TC-001"] })];
        const h = html({ cases: pair });
        expect(h).toMatch(/<h3[^>]*>2 test cases for 4 pages<\/h3>/);
        expect(h).toContain("TC-001 · Medium priority · May be the same as TC-001-2<");
        expect(h).toContain("TC-001-2 · Medium priority · May be the same as TC-001<");
        expect(h.match(/Show them together/g)).toHaveLength(2);
        expect(part(h, "outcome-first")).toContain("2 test cases may be the same as another one");
        const run = html({ cases: [pair[1]!] });
        expect(run).not.toContain("Show them together");
        expect(run).toContain('href="#/projects/p1/agents/test-generation?find=TC-001"');
        // A case much like several names two and counts the rest.
        expect(html({ cases: [kase("TC-001", "/", { maybeSame: ["TC-001-2", "TC-001-3", "TC-001-4", "TC-001-5"] })] })).toContain("May be the same as TC-001-2, TC-001-3 and 2 more<");
    });

    it("puts cases that may be the same side by side whatever their priority", () => {
        const list = [kase("TC-001", "/", { priority: "low", maybeSame: ["TC-004"] }), kase("TC-002", "/", { priority: "critical", maybeSame: ["TC-002-2"] }), kase("TC-002-2", "/", { maybeSame: ["TC-002"] }), kase("TC-004", "/", { priority: "critical", maybeSame: ["TC-001"] })];
        expect(alikeTogether(list).map((c) => c.id)).toEqual(["TC-001", "TC-004", "TC-002", "TC-002-2"]);
    });

    it("folds the pages without cases, with why", () => {
        const w = part(html(), "outcome-without");
        expect(w).toContain("Pages without test cases (2)");
        expect(w).toMatch(/another filter or number[\s\S]*\/products\?category=books[\s\S]*No test case starts here[\s\S]*\/about/);
    });

    it("asks only for what a person can add; what the AI dropped is under Technical details", () => {
        const h = html();
        const better = part(h, "outcome-better");
        expect(better).toContain("Add a requirements document");
        expect(better).toContain("#/projects/p1/requirements");
        expect(better).toContain("Add the API description");
        expect(better).not.toContain("dropped");
        const technical = part(h, "outcome-missing");
        expect(technical).toContain("Technical details");
        expect(technical).toContain(DROPPED);
        for (const jargon of ["response schema", "rules are inferred"]) expect(h).not.toContain(jargon);
        // A project with requirements is not told to add them; a source that failed is a problem to look at, not a note.
        const has = html({ cases: [kase("TC-001", "/", { requirement: "REQ-1" })], missing: [NO_REQS, "The API description api.yaml could not be used: it is not valid."] });
        expect(has).not.toContain("Add a requirements document");
        expect(part(has, "outcome-first")).toContain("The API description api.yaml could not be used");
    });
});
