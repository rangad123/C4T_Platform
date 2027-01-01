/**
 * An agent's report on its page without a browser (web/src/features/agent-workspace/report/AgentReportView.tsx): the result, each problem
 * once and closed, what was checked and what was not; everything else folded; no labels, citation chains or zero tiles.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { sampleReport } from "../fixtures/agent-report-sample.js";
import type { AgentReport } from "../../web/src/features/agent-workspace/report/types.js";

vi.mock("../../web/src/features/auth/permissions.js", () => ({ useCan: () => () => true }));
const { Report } = await import("../../web/src/features/agent-workspace/report/AgentReportView.js");
const draw = (r = sampleReport()) => renderToStaticMarkup(createElement(Report, { r: r as AgentReport, projectId: "p1" }));
/** What is on the page before anything is opened: the closed folds keep only their labels. */
const closed = (html: string) => {
    let out = html;
    for (let was = ""; was !== out; ) {
        was = out;
        out = out.replace(/<details(?![^>]* open)[^>]*><summary>((?:(?!<details|<\/summary>)[\s\S])*)<\/summary>(?:(?!<details|<\/details>)[\s\S])*<\/details>/g, "$1");
    }
    return out.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
};

describe("the report on the page", () => {
    it("closed, it is the result, one line per problem, what was checked and what was not", () => {
        const text = closed(draw());
        expect(text).toContain("1 of 3 API calls answers differently from its contract: POST /orders.");
        expect(text).toContain("Problems (1)");
        expect(text.split("POST /orders leaves out the total")).toHaveLength(2);
        expect(text).toContain("Run 2 covered 3 endpoints.");
        expect(text).toContain("What was not checked, and why Calls that change data were left out.");
        expect(text).toContain("All evidence (4)");
        expect(text).not.toMatch(/\bFact\b|Observed|Next step|\bE\d\b|Not run|A client that reads the total breaks/);
    });

    it("a problem opens to what it means, what to do, how to see it again and its evidence", () => {
        const html = draw();
        const row = html.slice(html.indexOf('data-testid="report-finding"'), html.indexOf('data-testid="report-next"'));
        for (const t of ["A client that reads the total breaks.", "Return the total in every order answer.", "How to see it again", "Evidence (2)", "Failed the same way 3 of 3 times", "POST /orders → HTTP 200 &lt;script&gt;x&lt;/script&gt;"]) expect(row, t).toContain(t);
        expect(row).toContain("/api/artifacts/shot1");
    });

    it("keeps everything else one fold away, and an AI's likely explanation says both", () => {
        const html = draw();
        for (const t of ["Endpoints", "Every call", "Terms used", "About this report", "A claim about GET /cart"]) expect(html, t).toContain(t);
        expect(html).toMatch(/Likely: The order total[^<]*<span class="t-meta"> \(written by AI\)/);
    });

    it("what is only to consider is apart from the problems, and a list is shown when there is no problem of its own", () => {
        const f = sampleReport().findings[0]!;
        const both = closed(draw(sampleReport({ findings: [f, { ...f, id: "f2", title: "A minor thing", toConsider: true }] })));
        expect(both).toContain("Problems (1)");
        expect(both).toContain("To consider (1)");
        const list = { id: "gaps", kind: "findings" as const, title: "Cases to complete", claims: [], table: { columns: [{ key: "id", label: "Case" }], rows: [{ cells: { id: "TC-003" } }] } };
        expect(closed(draw(sampleReport({ findings: [], sections: [list] })))).toContain("TC-003");
        expect(closed(draw(sampleReport({ sections: [list] })))).not.toContain("TC-003");
    });
});
