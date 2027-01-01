/**
 * The Bug Triage screens without a browser (web/src/features/triage): what to do next says each count once and no zeros, the list leaves
 * out columns that are empty on every row, and the decision history names the person a bug was given to.
 *
 * A .tsx file: it imports the screens themselves, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { decisionSentence } from "../../web/src/features/triage/BugPage.js";
import { BugTable, NextSteps, tabsShown } from "../../web/src/features/triage/TriagePage.js";
import { DEFAULT_TRIAGE_SETTINGS, type BugRow, type Decision, type TriageSummary } from "../../web/src/features/triage/types.js";

const summary = (tiles: Partial<TriageSummary["tiles"]>, over: Partial<TriageSummary> = {}): TriageSummary => ({
    tiles: { total: 39, critical: 0, high: 0, medium: 0, low: 0, duplicates: 0, awaitingApproval: 0, ...tiles },
    insights: { fixNow: 0, duplicates: 0, invalid: 0, deferred: 0, awaiting: 0 },
    tabs: { all: 39, triaged: 39, needsReview: 0, duplicates: 0, critical: 0, defer: 0 },
    newOrChanged: 0,
    openBugs: 39,
    lastAnalysisAt: null,
    run: null,
    settings: DEFAULT_TRIAGE_SETTINGS,
    can: { write: true, approve: true, run: true, export: true },
    ...over,
});
const words = (html: string) => html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const next = (s: TriageSummary) => words(renderToStaticMarkup(createElement(NextSteps, { s, hrefWith: () => "#" })));

describe("what to do next", () => {
    it("says each count once, the urgent ones first, and no zeros", () => {
        const text = next(summary({ critical: 9, high: 8, medium: 15, low: 7, duplicates: 4, awaitingApproval: 39 }));
        expect(text.match(/\d+ [a-z]+/g)).toEqual(["9 bugs", "39 bugs", "4 possible", "8 high", "15 medium", "7 can"]);
        expect(text).toContain("9 bugs to fix now");
        expect(text).toContain("39 bugs waiting for your approval");
        // Bugs nobody has analysed have no urgency yet: never "no bug is urgent".
        expect(next({ ...summary({}), newOrChanged: 39 })).toBe("|39 bugs are not analysed yet|");
        expect(next(summary({ medium: 2 }))).toBe("|No bug is urgent or waiting for a decision|Less urgent: |2 medium priority (P2)|");
    });

    it("offers the two main lists, and the open one when it is another", () => {
        expect(tabsShown(summary({}), "all")).toEqual(["all", "triaged"]);
        expect(tabsShown(summary({}), "critical")).toEqual(["all", "triaged", "critical"]);
    });
});

describe("the bug list", () => {
    const row = (n: number, over: Partial<BugRow>): BugRow => ({
        id: `b${n}`, ref: `BUG-${n}`, number: n, externalRef: null, source: "import", title: `Bug ${n}`, category: null, severity: null, priority: null, status: "ai_analysed",
        assignee: null, aiConfidence: 70, duplicateOf: null, changed: false, analysed: true, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", ...over,
    });
    const heads = (items: BugRow[]) => {
        const list = { data: { items, total: items.length }, error: undefined, loading: false, reload: async () => {} } as never;
        const html = renderToStaticMarkup(createElement(BugTable, { id: "p", list, page: 1, qs: "", hrefWith: () => "#" }));
        return [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
    };

    it("leaves out a column that is empty on every row, and keeps one that any row fills", () => {
        expect(heads([row(1, { severity: "high" }), row(2, {})])).toEqual(["Bug ID", "Title", "Severity", "Status"]);
        expect(heads([row(1, {}), row(2, { priority: "P1", assignee: { id: "u", name: "Asha Rao" } })])).toEqual(["Bug ID", "Title", "Priority", "Assigned to", "Status"]);
    });
});

describe("the decision history", () => {
    it("names who a bug was assigned to and who retests it: the server sends the name, not the id", () => {
        const d = (action: Decision["action"], toValue: string | null): Decision => ({ id: "d", action, fromValue: null, toValue, note: null, actor: null, createdAt: "2026-12-01T10:00:00Z" });
        expect(decisionSentence(d("ASSIGN", "Dana Dev"), new Map([["u-dev", "Dana Dev"]]))).toBe("Assigned it to Dana Dev");
        expect(decisionSentence(d("SEND_RETEST", "Quinn QA"), new Map())).toBe("Sent it for retest to Quinn QA");
        expect(decisionSentence(d("ASSIGN", null), new Map())).toBe("Assigned it");
    });
});
