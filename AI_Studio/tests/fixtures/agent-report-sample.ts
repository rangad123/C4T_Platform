/** A hand-written AgentReport (reports/agent-report.ts) with every part filled, for the report's HTML and web view tests. */
import type { AgentReport } from "../../src/platform/reports/agent-report.js";

export const JOB = "job-0000-run-2";

export function sampleReport(over: Partial<AgentReport> = {}): AgentReport {
    return {
        version: 1,
        agentId: "api",
        title: "Shop <&>: API testing report, run 2",
        generatedAt: "2026-11-28T10:15:00.000Z",
        scope: { projectName: "Shop <&>", application: "https://shop.example", runs: [{ jobId: JOB, number: 2, status: "COMPLETED", startedAt: "2026-11-28T10:00:00.000Z" }], single: true, objective: "Test each safe API call against the OpenAPI document." },
        summary: {
            headline: "1 of 3 API calls answers differently from its contract: POST /orders.",
            verdict: "problems-found",
            author: "rules",
            claims: [
                { id: "c1", kind: "fact", text: "3 API tests ran: 2 passed, 1 failed.", evidence: ["run:" + JOB], author: "rules" },
                { id: "c2", kind: "hypothesis", text: "The order total is probably left out when the cart is empty <b>.", evidence: ["req:t1:1"], author: "ai", basis: "3 of 3 attempts failed the same way" },
            ],
        },
        metrics: { tests: 3, passed: 2, failed: 1, notRun: 0 },
        sections: [
            { id: "scope", kind: "scope", title: "Objective and scope", claims: [{ id: "c3", kind: "fact", text: "Run 2 covered 3 endpoints.", evidence: ["run:" + JOB], author: "rules" }] },
            {
                id: "api-endpoints",
                kind: "results",
                title: "Endpoints",
                claims: [],
                table: {
                    columns: [
                        { key: "endpoint", label: "Endpoint" },
                        { key: "expected", label: "Expected" },
                        { key: "status", label: "Answered", align: "right" },
                    ],
                    rows: [
                        { cells: { endpoint: "POST /orders", expected: "HTTP 201", status: 200 }, tone: "bad", evidence: ["req:t1:1"] },
                        { cells: { endpoint: "GET /users/{id}", expected: "HTTP 200", status: 200 }, tone: "ok" },
                    ],
                    note: "Answered: the status the run saw.",
                },
            },
            { id: "findings", kind: "findings", title: "Findings", claims: [], findings: ["f1"] },
            { id: "appendix-calls", kind: "appendix", title: "Every call", claims: [{ id: "c4", kind: "observation", text: "GET /health answered 200.", evidence: ["req:t2:1"], author: "rules" }], collapsed: true },
        ],
        findings: [
            {
                id: "f1",
                title: "POST /orders leaves out the total",
                severity: "high",
                severityBasis: "A contract field is missing",
                impact: { id: "c5", kind: "observation", text: "A client that reads the total breaks.", evidence: ["req:t1:1"], author: "rules" },
                confidence: "high",
                confidenceBasis: "Reproduced 3 of 3",
                verified: true,
                stateLabel: "Confirmed",
                affected: ["POST /orders"],
                claims: [{ id: "c6", kind: "fact", text: "The answer has no field \"total\".", evidence: ["req:t1:1"], author: "rules" }],
                recommendation: { id: "c7", kind: "recommendation", text: "Return the total in every order answer.", evidence: [], author: "rules" },
                reproduction: { same: 3, of: 3 },
                steps: ["POST /orders with an empty cart", "Read the answer"],
                evidence: ["req:t1:1", "art:shot1"],
                testId: "t1",
                findingId: "f1",
            },
        ],
        recommendations: [{ id: "c8", kind: "recommendation", text: "Fix POST /orders first: it is the only failing call.", evidence: ["req:t1:1"], author: "rules" }],
        limitations: [{ id: "c9", kind: "fact", text: "Calls that change data were left out.", evidence: ["run:" + JOB], author: "rules" }],
        missingEvidence: [{ what: "A claim about GET /cart", why: "No request of it was recorded in run 2." }],
        evidence: [
            { id: "run:" + JOB, kind: "run", jobId: JOB, agentId: "api", label: "Run 2 (completed)" },
            { id: "req:t1:1", kind: "request", jobId: JOB, agentId: "api", label: "POST /orders, run 2", excerpt: "POST /orders → HTTP 200 <script>x</script>", testId: "t1" },
            { id: "req:t2:1", kind: "request", jobId: JOB, agentId: "api", label: "GET /health, run 2", excerpt: "GET /health → HTTP 200" },
            { id: "art:shot1", kind: "screenshot", jobId: JOB, agentId: "api", label: "Screenshot of /checkout, run 2", artifactId: "shot1" },
        ],
        glossary: [{ term: "Contract", meaning: "What the OpenAPI document says an answer holds." }],
        ...over,
    };
}
