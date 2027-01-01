/**
 * The plain words of the accessibility rules (src/engine/a11y/words.ts): every rule an audit can report has them, with the WCAG criterion
 * axe itself names, so the agent's page and its report never fall back to a rule id.
 */
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { WCAG_TAGS } from "../../../src/engine/a11y/audit.js";
import { FOCUS_VISIBLE_RULE, KEYBOARD_TRAP_RULE } from "../../../src/engine/a11y/keyboard.js";
import { ruleWords, toFixLine } from "../../../src/engine/a11y/words.js";

/** What an audit runs: axe leaves out experimental and deprecated rules when it is asked by tag. */
const audited = axe.getRules([...WCAG_TAGS]).filter((r) => !r.tags.includes("experimental") && !r.tags.includes("deprecated"));

describe("plain words for each accessibility rule", () => {
    it("has a title, a meaning, a fix and axe's own WCAG criterion for every rule an audit runs", () => {
        expect(audited.length).toBeGreaterThan(50);
        for (const r of audited) {
            const w = ruleWords(r.ruleId, r.help, "serious");
            expect(w.fix, r.ruleId).toBeTruthy();
            expect(w.title, r.ruleId).not.toBe(r.help);
            expect(w.title, r.ruleId).not.toMatch(/aria-|<|WCAG|axe/);
            const criterion = /^([\d.]+) \S.* \(level (A|AA)\)$/.exec(w.wcag ?? "")?.[1];
            expect(r.tags, r.ruleId).toContain(`wcag${criterion?.replaceAll(".", "")}`);
        }
    });

    it("has them for the two keyboard checks, which are not axe's", () => {
        expect(ruleWords(KEYBOARD_TRAP_RULE, "", "critical")).toMatchObject({ title: "Keyboard users get stuck", wcag: "2.1.2 No Keyboard Trap (level A)" });
        expect(ruleWords(FOCUS_VISIBLE_RULE, "", "serious")).toMatchObject({ title: "Keyboard users cannot see where they are", wcag: "2.4.7 Focus Visible (level AA)" });
    });

    it("keeps the checker's own sentence for a rule it does not know", () => {
        for (const rule of ["some-new-rule", "constructor"]) expect(ruleWords(rule, "Things must be so", "minor")).toMatchObject({ title: "Things must be so", what: "This is a small barrier or annoyance for some people with disabilities.", fix: null, wcag: null });
    });
});

describe("the result in one line", () => {
    const page = (issues: string[], state = "issues", moreRules = 0) => ({ state, issues: issues.map((rule) => ({ rule })), moreRules });
    it("counts the problems and only the pages that have one: not a smaller issue's page, nor one marked not a bug", () => {
        const rules = [{ rule: "label" }, { rule: "list" }, { rule: "html-xml-lang-mismatch", belowLevel: true as const }];
        const pages = [page(["label", "list"]), page(["html-xml-lang-mismatch"]), page(["label"], "dismissed"), page([], "clean")];
        expect(toFixLine({ rules, pages })).toBe("2 things to fix on 1 page");
        expect(toFixLine({ rules: rules.slice(2), pages })).toBe("Nothing to fix");
        expect(toFixLine({ rules, pages: [page(["label", "list"], "issues", 2)] })).toBe("At least 2 things to fix on 1 page");
    });
});
