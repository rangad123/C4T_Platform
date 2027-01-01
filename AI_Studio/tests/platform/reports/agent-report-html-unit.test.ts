/**
 * The agent report as a file (src/platform/reports/agent-report-html.ts): first what a manager reads (the result, each problem once, what
 * was checked, what was not), then the appendix (each problem's details and evidence, the agent's sections, other evidence, terms),
 * everything escaped, no script and no embedded screenshot, and the file name. The web's copy of the model's types matches the server's.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../src/config.js";
import { agentReportFileName, renderAgentReportHtml } from "../../../src/platform/reports/agent-report-html.js";
import { apiDetailHtml } from "../../../src/platform/reports/api-report.js";
import { findingNext } from "../../../src/platform/reports/writing.js";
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

    it("puts the result first, then the problems, what was checked and what was not, and everything else in the appendix", () => {
        const order = ['id="summary"', 'id="findings"', 'id="next"', 'id="s-scope"', 'id="limits"', 'class="appendix"', 'aria-label="Contents"', 'id="details"', 'id="s-api-endpoints"', 'id="s-appendix-calls"', 'id="missing"', 'id="evidence"', 'id="glossary"', 'id="about"'].map((s) => at(html, s));
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(html).toContain('<p class="lead">1 of 3 API calls answers differently from its contract: POST /orders.</p>');
        // No tile row: the counts are in the sentences, and a 0 says nothing.
        expect(html).not.toMatch(/class="stats?"|Not run/);
        // What the agent set out to do is said once, at the end.
        expect(html.split("Test each safe API call against the OpenAPI document.").length - 1).toBe(1);
        expect(at(html, "Test each safe API call")).toBeGreaterThan(at(html, 'id="about"'));
    });

    it("says a problem once before the appendix, and a findings-only section never as its own section", () => {
        const front = html.slice(0, at(html, 'class="appendix"'));
        expect(html).not.toContain('id="s-findings"');
        expect(front.split("POST /orders leaves out the total").length - 1).toBe(1);
    });

    it("has no label in front of a sentence and one evidence link per problem, which leads to its numbered evidence", () => {
        expect(html).not.toMatch(/>(?:Fact|Observed|Next step)</);
        const card = html.slice(at(html, 'id="f-1"'), at(html, 'id="next"'));
        expect(card.match(/<a /g)).toHaveLength(1);
        expect(card).toContain('<a href="#d-1">Evidence (2) and details</a>');
        const details = html.slice(at(html, 'id="d-1"'), at(html, 'id="s-api-endpoints"'));
        expect(details).toContain('<li id="e-2"><span class="mono">E2</span> POST /orders, run 2');
        expect(details).toContain('<li id="e-4">');
        // Each link has its target, and each piece of evidence is written once.
        const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
        expect(new Set(ids).size).toBe(ids.length);
        for (const m of html.matchAll(/href="#([^"]+)"/g)) expect(ids, m[1]).toContain(m[1]);
        expect(ids.filter((x) => x!.startsWith("e-")).sort()).toEqual(["e-1", "e-2", "e-3", "e-4"]);
        expect(html).toContain("The file is kept in AI Studio");
        expect(html).not.toMatch(/<img|<script|data:image/);
    });

    it("a part's evidence is one line of ranges, not a link after each sentence", () => {
        const evidence = [1, 2, 3, 4, 5].map((n) => ({ id: `r${n}`, kind: "request" as const, jobId: JOB, agentId: "api" as const, label: `Request ${n}` }));
        const claims = [1, 2, 3, 5].map((n) => ({ id: `k${n}`, kind: "fact" as const, text: `Sentence ${n}.`, evidence: [`r${n}`], author: "rules" as const }));
        const one = renderAgentReportHtml(sampleReport({ evidence, sections: [{ id: "x", kind: "results", title: "X", claims }], findings: [], recommendations: [], limitations: [], summary: { ...sampleReport().summary, claims: [] } }));
        expect(one).toContain('<p class="mute">Evidence: <a href="#e-1">E1</a>–<a href="#e-3">E3</a>, <a href="#e-5">E5</a></p>');
        expect(one.match(/href="#e-/g)).toHaveLength(3);
    });

    it("escapes every text, says what was AI, the missing evidence and the reproduction", () => {
        expect(html).toContain("Shop &lt;&amp;&gt;");
        expect(html).toContain("empty &lt;b&gt;.");
        expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
        expect(html).toMatch(/Likely: The order total.*\(written by AI\)/);
        expect(html).toContain("A claim about GET /cart");
        expect(html).toContain("Failed the same way 3 of 3 times");
        expect(html).toContain('<tr class="tone-bad">');
    });

    it("adds an appendix of trusted HTML when given, and leaves out empty parts", () => {
        const withApp = renderAgentReportHtml(sampleReport(), { appendix: { title: "All API tests", html: "<table><tr><td>x</td></tr></table>" } });
        expect(at(withApp, 'id="appendix"')).toBeLessThan(at(withApp, 'id="evidence"'));
        const bare = renderAgentReportHtml(sampleReport({ findings: [], recommendations: [], limitations: [], missingEvidence: [], glossary: [], sections: [] }));
        expect(bare).not.toMatch(/id="findings"|id="next"|id="limits"|id="glossary"|id="details"|aria-label="Contents"/);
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
        expect(html.slice(html.indexOf('id="f-1"'), html.indexOf('id="next"'))).toContain("<strong>What to do:</strong> Return the total in every order answer.");
        expect(html).toContain("Failed the same way 3 of 3 times");
        expect(html).not.toContain("Reproduced 3 of 3");
        const other = renderAgentReportHtml(sampleReport({ findings: sampleReport().findings.map((f) => ({ ...f, confidenceBasis: "A person confirmed it on the page" })) }));
        expect(other).toContain("<dt>How sure</dt><dd>Confirmed. A person confirmed it on the page.</dd>");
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
                { id: "n1", kind: "recommendation", text: "Send the total in every order answer.", evidence: ["req:t1:1"], author: "rules", findingIds: ["f1"] },
                { id: "n2", kind: "recommendation", text: "Check the cart page.", evidence: [], author: "rules", findingIds: ["f9"] },
            ],
        });
        const html = renderAgentReportHtml(r);
        const card = html.slice(html.indexOf('id="f-1"'), html.indexOf('id="next"'));
        expect(card).toContain("<strong>What to do:</strong> Send the total in every order answer.");
        expect(card).not.toContain("Check the cart page");
        // A step for no listed problem is the only one under What to do next.
        const next = html.slice(html.indexOf('id="next"'), html.indexOf('id="s-scope"'));
        expect(next).toContain("Check the cart page.");
        expect(next).not.toContain("Send the total");
        // Two problems with one fix: the second points to the first.
        const twice = renderAgentReportHtml({ ...r, findings: [r.findings[0]!, { ...r.findings[0]!, id: "f2", title: "PUT /orders leaves out the total" }], recommendations: [{ ...r.recommendations[0]!, findingIds: ["f1", "f2"] }] });
        expect(twice.split("Send the total in every order answer").length - 1).toBe(1);
        expect(twice).toContain('The same as for <a href="#f-1">problem 1</a>.');
        // linked by id, not by the quoted title: another finding with the same title gets nothing
        expect(findingNext(r, { ...r.findings[0]!, id: "f2" })).toEqual([]);
    });
});
