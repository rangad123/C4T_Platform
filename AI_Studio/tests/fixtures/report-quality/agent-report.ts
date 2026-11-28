/**
 * A hand-written AgentReport (report-quality CONTRACT.md §3; reports/agent-report.ts) for the API agent, from real rows of the frozen
 * bench-shop-1 run (c4t-scratch/report-quality/rq-f/frozen/shop-1): project c6992fce, run 99e63c50, tests API-012 and API-034, their
 * confirmed findings and kept trace artifacts. RQ-E renders it; RQ-F's scorer tests read it. Every claim cites an evidence entry of
 * the same report, every entry is the API agent's and from the one run in scope, so it scores clean on traceability.
 */
export const RUN = "99e63c50-c861-4657-81a8-f71ba24418cc";
export const PROJECT = "c6992fce-d7f8-4fc8-b7c7-3f40275be777";

export const apiReport = {
    version: 1 as const,
    agentId: "api" as const,
    title: "Eval: bench-shop: API testing report, run 1",
    generatedAt: "2026-11-28T00:00:00.000Z",
    scope: {
        projectName: "Eval: bench-shop (2026-11-27 12:06:07)",
        application: "http://127.0.0.1:7100",
        runs: [{ jobId: RUN, number: 1, status: "PARTIALLY_COMPLETED", startedAt: "2026-11-27T12:11:33.616Z" }],
        single: true,
        objective: "Check that each documented endpoint of the shop API answers as its document says, including the inputs it must refuse.",
    },
    summary: {
        headline: "2 confirmed API defects: the shop accepts an invalid email at sign-up and a cart quantity above its limit of 10.",
        verdict: "problems-found" as const,
        claims: [
            { id: "c:s1", kind: "fact" as const, text: "POST /api/register accepted an email that is not an email address with 201 instead of refusing it with 400.", evidence: ["req:API-012:1"], author: "rules" as const, basis: "3 of 3 attempts failed the same way" },
            { id: "c:s2", kind: "fact" as const, text: "POST /api/cart/items accepted a quantity above its maximum of 10 with 201 instead of 400.", evidence: ["req:API-034:3"], author: "rules" as const, basis: "3 of 3 attempts failed the same way" },
        ],
        author: "rules" as const,
    },
    metrics: { tests: 2, passed: 0, failed: 2, findings: 2 },
    sections: [
        {
            id: "api-endpoints",
            kind: "results" as const,
            title: "Endpoints tested",
            claims: [],
            table: {
                columns: [
                    { key: "endpoint", label: "Endpoint" },
                    { key: "expected", label: "Expected" },
                    { key: "answered", label: "Answered", align: "right" as const },
                ],
                rows: [
                    { cells: { endpoint: "POST /api/register", expected: "400 for an invalid email", answered: "201" }, evidence: ["req:API-012:1"], tone: "bad" as const },
                    { cells: { endpoint: "POST /api/cart/items", expected: "400 for quantity above 10", answered: "201" }, evidence: ["req:API-034:3"], tone: "bad" as const },
                ],
            },
        },
    ],
    findings: [
        {
            id: "76843a16-adcb-4474-a02f-32dbccfd771f",
            title: "POST /api/register accepts an invalid email address",
            severity: "medium" as const,
            severityBasis: "input validation documented by the API",
            impact: { id: "c:i1", kind: "observation" as const, text: "Accounts can be created with an email address nobody can receive mail at.", evidence: ["req:API-012:1"], author: "rules" as const },
            confidence: "high" as const,
            confidenceBasis: "3 of 3 attempts failed the same way",
            verified: true,
            stateLabel: "Confirmed",
            affected: ["POST /api/register"],
            claims: [{ id: "c:f1", kind: "fact" as const, text: "The API document says 400 (Invalid input); the run received 201.", evidence: ["req:API-012:1", "art:595ac8b1-dce7-44d3-b3cc-63cdd8d6e5da"], author: "rules" as const }],
            recommendation: { id: "c:r1", kind: "recommendation" as const, text: "Validate the email format in the register handler and answer 400 before creating the account.", evidence: [], author: "rules" as const },
            reproduction: { same: 3, of: 3 },
            steps: ['POST /api/register with an "email" that is not an email address'],
            evidence: ["req:API-012:1", "art:595ac8b1-dce7-44d3-b3cc-63cdd8d6e5da"],
            testId: "db4b0121-957a-4fa6-8265-06d3606e8659",
            findingId: "76843a16-adcb-4474-a02f-32dbccfd771f",
        },
        {
            id: "23174724-2b3a-4a8b-aa2e-68a3f31c51a6",
            title: "POST /api/cart/items accepts a quantity above 10",
            severity: "medium" as const,
            severityBasis: "input validation documented by the API",
            impact: null,
            confidence: "high" as const,
            confidenceBasis: "3 of 3 attempts failed the same way",
            verified: true,
            stateLabel: "Confirmed",
            affected: ["POST /api/cart/items"],
            claims: [{ id: "c:f2", kind: "fact" as const, text: "The API document says 400 (Invalid quantity); the run received 201.", evidence: ["req:API-034:3"], author: "rules" as const }],
            recommendation: null,
            reproduction: { same: 3, of: 3 },
            steps: ["Sign up", "POST /api/cart/items with quantity 11"],
            evidence: ["req:API-034:3"],
            testId: "836fdc1b-18f5-4082-9e8b-73661ca11fd4",
            findingId: "23174724-2b3a-4a8b-aa2e-68a3f31c51a6",
        },
    ],
    recommendations: [{ id: "c:r2", kind: "recommendation" as const, text: "Fix the register validation first: it lets bad data into every later order.", evidence: ["req:API-012:1"], author: "rules" as const }],
    limitations: [{ id: "c:l1", kind: "fact" as const, text: "The run stopped before it finished, so endpoints it did not reach are not covered.", evidence: ["run:99e63c50"], author: "rules" as const }],
    missingEvidence: [],
    evidence: [
        { id: "run:99e63c50", kind: "check" as const, jobId: RUN, agentId: "api" as const, label: "Run 1" },
        { id: "req:API-012:1", kind: "request" as const, jobId: RUN, agentId: "api" as const, label: "Request of API-012", testId: "db4b0121-957a-4fa6-8265-06d3606e8659", excerpt: "POST /api/register → 201" },
        { id: "req:API-034:3", kind: "request" as const, jobId: RUN, agentId: "api" as const, label: "Request of API-034", testId: "836fdc1b-18f5-4082-9e8b-73661ca11fd4", excerpt: "POST /api/cart/items → 201" },
        { id: "art:595ac8b1-dce7-44d3-b3cc-63cdd8d6e5da", kind: "trace" as const, jobId: RUN, agentId: "api" as const, label: "Trace of API-012, run 1", artifactId: "595ac8b1-dce7-44d3-b3cc-63cdd8d6e5da", testId: "db4b0121-957a-4fa6-8265-06d3606e8659" },
    ],
    glossary: [{ term: "API document", meaning: "The OpenAPI file that says what each endpoint accepts and answers." }],
};
