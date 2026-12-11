/**
 * The agent report as a file (src/platform/reports/agent-report-html.ts): the order a reader needs (summary and verdict, key findings,
 * what to do next, the agent's sections, limitations, evidence, terms), the contents list, the citations as links to numbered evidence,
 * everything escaped, no script and no embedded screenshot, and the file name. The web's copy of the model's types matches the server's.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../src/config.js";
import { agentReportFileName, findingNext, renderAgentReportHtml } from "../../../src/platform/reports/agent-report-html.js";
import { apiDetailHtml } from "../../../src/platform/reports/api-report.js";
import type { ApiOutcome, ApiTestRow } from "../../../src/platform/agent-outcomes/api.js";
import { JOB, sampleReport } from "../../fixtures/agent-report-sample.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const at = (html: string, s: string) => {
    const i = html.indexOf(s);
    expect(i, s).toBeGreaterThanOrEqual(0);
    return i;
};

describe("renderAgentReportHtml", () => {
    const html = renderAgentReportHtml(sampleReport());

    it("puts the verdict and summary first, then key findings, what to do next, the sections, limitations, evidence and terms", () => {
        const order = ['id="summary"', 'aria-label="Contents"', 'id="findings"', 'id="next"', 'id="s-scope"', 'id="s-api-endpoints"', 'id="s-appendix-calls"', 'id="limits"', 'id="evidence"', 'id="glossary"'].map((s) => at(html, s));
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(html).toContain("Problems found");
        expect(html).toContain("1 of 3 API calls answers differently from its contract: POST /orders.");
        // The objective is said once, in the scope section.
        expect(html.split("Test each safe API call against the OpenAPI document.").length - 1).toBe(1);
        expect(at(html, "Test each safe API call")).toBeGreaterThan(at(html, 'id="s-scope"'));
    });

    it("lists a findings-only section once, under Key findings, never again as its own section", () => {
        expect(html).not.toContain('id="s-findings"');
        expect(html.split("POST /orders leaves out the total").length - 1).toBe(1);
    });

    it("links each citation to its numbered evidence, and says a screenshot stays in AI Studio without embedding it", () => {
        expect(html).toContain('<a href="#e-2">E2</a>');
        expect(html).toContain('<li id="e-2"><span class="mono">E2</span> POST /orders, run 2');
        expect(html).toContain("The file is kept in AI Studio");
        expect(html).not.toMatch(/<img|<script|data:image/);
        expect(html).toContain("Run 2");
    });

    it("escapes every text, says what was AI, the missing evidence and the reproduction", () => {
        expect(html).toContain("Shop &lt;&amp;&gt;");
        expect(html).toContain("empty &lt;b&gt;.");
        expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
        expect(html).toMatch(/Likely<\/span> The order total.*<span class="by">AI<\/span>/);
        expect(html).toContain("A claim about GET /cart");
        expect(html).toContain("Failed the same way 3 of 3 times");
        expect(html).toContain('<tr class="tone-bad">');
    });

    it("adds an appendix of trusted HTML when given, and leaves out empty parts", () => {
        const withApp = renderAgentReportHtml(sampleReport(), { appendix: { title: "All API tests", html: "<table><tr><td>x</td></tr></table>" } });
        expect(at(withApp, 'id="appendix"')).toBeLessThan(at(withApp, 'id="evidence"'));
        const bare = renderAgentReportHtml(sampleReport({ findings: [], recommendations: [], limitations: [], missingEvidence: [], glossary: [], sections: [] }));
        expect(bare).not.toMatch(/id="findings"|id="next"|id="limits"|id="glossary"|aria-label="Contents"/);
    });

    it("names the file after the agent, the project and the run", () => {
        expect(agentReportFileName(sampleReport(), new Date("2026-11-28T00:00:00Z"))).toBe("api-report-shop-run-2-2026-11-28");
        expect(agentReportFileName(sampleReport({ scope: { ...sampleReport().scope, single: false } }), new Date("2026-11-28T00:00:00Z"))).toBe("api-report-shop-2026-11-28");
        expect(JOB).toBeTruthy();
    });
});

describe("saying each thing once in the file (RQ-G)", () => {
    it("keeps a finding's own next step in its card, and says a replay count once (Repeated, not again as the confidence basis)", () => {
        const html = renderAgentReportHtml(sampleReport());
        const card = html.slice(html.indexOf('id="f-1"'), html.indexOf('id="next"'));
        expect(card).toContain("<strong>What to do:</strong> Return the total in every order answer.");
        expect(card).toContain("Failed the same way 3 of 3 times");
        expect(card).not.toContain("Reproduced 3 of 3");
        const other = renderAgentReportHtml(sampleReport({ findings: sampleReport().findings.map((f) => ({ ...f, confidenceBasis: "A person confirmed it on the page" })) }));
        expect(other).toContain("<dt>Confidence basis</dt><dd>A person confirmed it on the page</dd>");
    });

    it("the API appendix is one compact row per test that links to its finding, never the finding's sentences again", () => {
        const r = sampleReport();
        const body = '{"email":"qa@example.test"}';
        const row = (over: Partial<ApiTestRow>): ApiTestRow => ({ testId: "t9", testKey: "API-009", title: "GET /health: succeeds", method: "GET", path: "/health", expectedStatus: "200", contract: "matches", contractNote: null, result: "pass", jobId: JOB, answered: [200], evidence: null, ...over });
        const fail = (testId: string, testKey: string, reason: string) =>
            row({ testId, testKey, title: `POST /orders: ${testKey} refuses bad input`, method: "POST", path: "/orders", expectedStatus: "400", result: "fail", answered: [200], contract: "differs", contractNote: "response.total: missing", evidence: { request: { method: "POST", path: "/orders", query: { draft: "1" }, body }, response: { statuses: [200], reason } } });
        const o: ApiOutcome = {
            runs: 1,
            headline: "3 API tests: 1 passed, 2 failed, 1 verified finding",
            summary: { tests: 3, passed: 1, failed: 2, notRun: 0 },
            tests: [row({}), fail("t1", "API-001", "The answer has no total"), fail("t7", "API-007", "Expected 400, got 200")],
            findings: [{ id: "f1", testId: "t1", endpoint: "POST /orders", title: "POST /orders leaves out the total", state: "confirmed", stateLabel: "Confirmed", severity: "high", expected: "A total field", observed: "No total field", reproduced: { same: 3, of: 3 } }],
        };
        const html = apiDetailHtml(o, r);
        expect(html.match(/<tr>/g)).toHaveLength(4); // the header and one row per test
        expect(html).toContain('<a href="#f-1">Finding 1</a>');
        // The finding states why API-001 failed; API-007 has no finding, so its row keeps its reason.
        expect(html).not.toContain("The answer has no total");
        expect(html).toContain("Why it failed: Expected 400, got 200");
        // The verified finding is a key finding: not told again here.
        expect(html).not.toContain("No total field");
        // The difference from the API document is the report's own table; the concrete request sent is kept.
        expect(html).not.toContain("response.total: missing");
        expect(html).toContain("Sent POST /orders?draft=1");
        // A body two tests sent is listed once, with both tests.
        expect(html.split(esc(body)).length - 1).toBe(1);
        expect(html).toContain("API-001, API-007");
        // Without the report, nothing is linked and nothing is dropped.
        const alone = apiDetailHtml(o);
        expect(alone).not.toContain("#f-");
        expect(alone).toContain("The answer has no total");
        expect(alone).toContain("response.total: missing");
        expect(alone).toContain("POST /orders leaves out the total");
        expect(alone).toContain("What happened: No total field");
    });
});

describe("the web's copy of the report model", () => {
    it("is the server model's type block, word for word", () => {
        const block = (file: string, from: string, to: string) => {
            const s = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
            return s.slice(s.indexOf(from), to ? s.indexOf(to) : undefined).replace(/\s+/g, " ").trim();
        };
        const server = block("src/platform/reports/agent-report.ts", "export const AGENT_REPORT_VERSION", "/** A claim; its id is stable");
        const web = block("web/src/features/agent-workspace/report/types.ts", "export const AGENT_REPORT_VERSION", "");
        expect(server.length).toBeGreaterThan(1000);
        expect(web).toBe(server);
    });
});

describe("a finding's next step", () => {
    it("is the report's recommendation that lists it in findingIds when the finding has none of its own", () => {
        const base = sampleReport();
        const r = sampleReport({
            findings: base.findings.map((f) => ({ ...f, recommendation: null })),
            recommendations: [
                { id: "n1", kind: "recommendation", text: "Send the total in every order answer (for “POST /orders leaves out the total”).", evidence: ["req:t1:1"], author: "rules", findingIds: ["f1"] },
                { id: "n2", kind: "recommendation", text: "Check the cart page.", evidence: [], author: "rules", findingIds: ["f9"] },
            ],
        });
        const html = renderAgentReportHtml(r);
        const card = html.slice(html.indexOf('id="f-1"'), html.indexOf('id="next"'));
        // Said once, under What to do next; the card links to it by number (RQ-G: a shared next step is not repeated in every card).
        expect(card).toContain('<dt>What to do</dt><dd><a href="#n-1">Next step 1</a></dd>');
        expect(card).not.toContain("Send the total in every order answer");
        expect(html).toContain('<li id="n-1">Send the total in every order answer');
        expect(html.split("Send the total in every order answer").length - 1).toBe(1);
        expect(card).not.toContain("Check the cart page");
        expect(card).not.toContain("#n-2");
        // linked by id, not by the quoted title: another finding with the same title gets nothing
        expect(findingNext(r, { ...r.findings[0]!, id: "f2" })).toEqual([]);
    });
});
