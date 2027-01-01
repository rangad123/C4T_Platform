/**
 * Agent Workspace W2a: the API Testing Agent's outcome (SPEC §3; owner 2026-11-25: one table of its API tests with method, path, the
 * expected status and contract, PASS or FAIL and a failure's evidence, plus its verified API findings; nothing else), computed on read from what its runs saved: the API tests (meta.endpoint), the statuses the
 * API answered (api_snapshots) and the findings of its tests (candidate_findings, verified states only).
 *
 *   GET /api/projects/:id/workspace/api/outcome[?run=]   and the card's headline in GET /api/projects/:id/workspace
 *
 * Browser-free: node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/agents/agent-outcome-api.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { CONTRACT_FAILURE_PREFIX } from "../../../src/engine/contracts/check.js";
import { findingFingerprint, type CandidateFindingInput } from "../../../src/engine/explore/finding.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { permissionRuleFor } from "../../../src/platform/auth/roles.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { recordObservations } from "../../../src/platform/quality/drift-store.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { putText } from "../../../src/platform/storage/object-store.js";
import { DEFAULT_JOB_OPTIONS, type JobStatus } from "../../../src/platform/repo.js";
import { testingAgentsOf } from "../../../src/platform/testing-agents/routes.js";
import { buildServer } from "../../../src/platform/server.js";

const KEY = "agent-outcome-api-key-7c2e";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let pid = "";
let appId = "";
let n = 0;
const ids: Record<string, string> = {};
const tests: Record<string, string> = {};

const get = async (url: string) => {
    const r = await app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });
    return { status: r.statusCode, body: JSON.parse(r.body) as any };
};
const wait = () => new Promise((r) => setTimeout(r, 5));

async function job(agentId: string | undefined, status: JobStatus, error?: string, extra: Record<string, unknown> = {}) {
    await wait();
    const j = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, ...(agentId ? { agentId: agentId as never } : {}), ...extra });
    platform.repo.setJobStatus(j.id, status, error);
    return j.id;
}

/** A test the engine saved in this run: `endpoint` and the other meta as orchestrator.ts persistNew writes them. */
function test(jobId: string, name: string, o: { endpoint?: string; schema?: boolean; meta?: Record<string, unknown>; status: "VALIDATED" | "NEEDS_REVIEW" | "FAILED_VALIDATION" | "PENDING"; reason?: string }) {
    const [method, p] = (o.endpoint ?? "GET /x").split(" ");
    const spec = TestSpecSchema.parse({
        testId: `API-${String(++n).padStart(3, "0")}`,
        title: `${o.endpoint ?? name}: succeeds with a valid request`,
        kind: "api",
        category: "API",
        steps: [{ action: "request", method, path: p }, { action: "assertResponse", check: "status", expected: 200 }, ...(o.schema ? [{ action: "assertResponse", check: "matchesSchema", schema: { type: "object" } }] : [])],
    });
    const suite = platform.repo.getOrCreateSuite(pid, "API", "api");
    const id = platform.repo.insertTest({ projectId: pid, suiteId: suite, jobId, spec, framework: "playwright-api", validationStatus: "PENDING", meta: { ...(o.endpoint ? { endpoint: o.endpoint } : {}), ...o.meta, layer: "api" } });
    platform.repo.updateTest(id, { validationStatus: o.status, reason: o.reason ?? null });
    tests[name] = id;
    return id;
}
const answered = (jobId: string, calls: Array<[string, string, number]>) =>
    recordObservations(platform.db, { projectId: pid, jobId, responses: calls.map(([method, p, status]) => ({ method, path: p, status, obs: null })) });

const finding = (scenario: string): CandidateFindingInput => ({
    objective: null,
    actions: { stepCount: 2 },
    expected: { text: "Answers 200 with the health document.", source: "openapi:GET /health" },
    observed: "Answered 500.",
    evidence: { screenshots: [], requests: ["GET /health -> 500"], console: [] },
    capture: "captured",
    independence: "independent",
    confidence: "high",
    fingerprint: findingFingerprint({ source: "openapi:GET /health", expected: "Answers 200 with the health document.", scenario }),
    modelVersion: null,
    replays: [],
});
/** A finding of this test, walked along the engine's path to `to`. */
async function findingOf(testName: string, jobId: string, to: "candidate" | "confirmed") {
    const store = new CandidateFindingStore(platform.sql);
    const id = (await store.upsert({ projectId: pid, jobId, testId: tests[testName], finding: finding(testName) })).finding.id;
    if (to === "confirmed") {
        await store.transition(pid, id, { to: "verification_pending", by: "engine" });
        await store.transition(pid, id, { to: "reproduced", by: "engine", set: { severity: "high", confidence: { confidence: "high", factors: [] } as never } });
        await store.transition(pid, id, { to: "confirmed", by: "engine" });
    }
    return id;
}

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-outcome-api-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "agent-outcome-api-secret-0123456789" } as never));
    app = await buildServer(platform);
    await app.ready();
    pid = platform.repo.createProject({ name: "API Store", platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["api", "security", "performance"], "test");
    appId = platform.repo.createApplication(pid, "http://127.0.0.1:6533", { ...DEFAULT_JOB_OPTIONS });

    // An older exploration that named no agent, with API, speed and security checks on (it counts for each of those agents): only its
    // endpoint test is the API agent's.
    ids.old = await job(undefined, "COMPLETED", undefined, { performanceChecks: true, securityChecks: true });
    test(ids.old, "items", { endpoint: "GET /items/{id}", status: "VALIDATED" });
    test(ids.old, "oldSlow", { endpoint: "GET /slow", meta: { performance: true }, status: "VALIDATED" });
    test(ids.old, "oldAdmin", { endpoint: "GET /admin", meta: { security: true }, status: "NEEDS_REVIEW", reason: "Missing header" });
    answered(ids.old, [["GET", "/items/sku-a", 200], ["GET", "/slow", 200], ["GET", "/admin", 200]]);
    await findingOf("oldAdmin", ids.old, "confirmed");

    // Run 1 (done): the users read matches its contract, the order create does not.
    ids.first = await job("api", "COMPLETED");
    test(ids.first, "users", { endpoint: "GET /users/{id}", schema: true, status: "VALIDATED" });
    test(ids.first, "orders", { endpoint: "POST /orders", schema: true, status: "NEEDS_REVIEW", reason: `${CONTRACT_FAILURE_PREFIX} the field "total" is missing [high]\nHow to fix: update the document` });
    // A second test of the same endpoint whose contract check passed: one answer that differed is still the row's word.
    test(ids.first, "orders2", { endpoint: "POST /orders", schema: true, status: "VALIDATED" });
    answered(ids.first, [["GET", "/users/42", 200], ["POST", "/orders", 201]]);

    // Another agent's runs in the same project: never in the API agent's outcome.
    ids.security = await job("security", "COMPLETED");
    test(ids.security, "admin", { endpoint: "GET /admin", meta: { security: true }, status: "NEEDS_REVIEW", reason: "Missing header" });
    await findingOf("admin", ids.security, "confirmed");
    ids.perf = await job("performance", "COMPLETED");
    test(ids.perf, "slow", { endpoint: "GET /slow", meta: { performance: true }, status: "VALIDATED" });

    // Run 2 (stopped): the users read again, this time without a contract check, and a health check whose 500 was verified.
    ids.second = await job("api", "FAILED", "Cancelled");
    test(ids.second, "users2", { endpoint: "GET /users/{id}", status: "VALIDATED" });
    test(ids.second, "health", { endpoint: "GET /health", status: "NEEDS_REVIEW", reason: "Server error: GET /health returned 500" });
    answered(ids.second, [["GET", "/users/7", 200], ["GET", "/users/8", 404], ["GET", "/health", 500]]);
    ids.verified = await findingOf("health", ids.second, "confirmed");
    await findingOf("users2", ids.second, "candidate");
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

/** The table's rows of one endpoint ("GET /users/{id}"), by test. */
const rows = (o: any, key: string) => (o.tests as any[]).filter((t) => `${t.method} ${t.path}` === key);
const keys = (o: any) => [...new Set((o.tests as any[]).map((t) => `${t.method} ${t.path}`))];

describe("the API Testing Agent's outcome", () => {
    it("is one table of its API tests (method, path, expected status and contract, PASS or FAIL), the newest run's tests per endpoint", async () => {
        const r = await get(`/api/projects/${pid}/workspace/api/outcome`);
        expect(r.status).toBe(200);
        expect(r.body.runs).toBe(3);
        expect(keys(r.body)).toEqual(["GET /health", "GET /items/{id}", "POST /orders", "GET /users/{id}"]);
        // The stopped run is the newest: its read of the users replaces run 1's.
        expect(rows(r.body, "GET /users/{id}")).toEqual([expect.objectContaining({ testId: tests.users2, expectedStatus: "200", contract: "not-checked", result: "pass", jobId: ids.second, evidence: null })]);
        // Both of run 1's order tests: the one whose answer differed from the document fails, the other passes.
        const orders = rows(r.body, "POST /orders");
        expect(orders.map((t: any) => [t.testId, t.result, t.contract])).toEqual([[tests.orders, "fail", "differs"], [tests.orders2, "pass", "matches"]]);
        expect(orders[0].contractNote).toBe('the field "total" is missing');
        expect(rows(r.body, "GET /health")[0]).toMatchObject({ result: "fail", expectedStatus: "200", contract: "not-checked" });
        expect(rows(r.body, "GET /items/{id}")[0]).toMatchObject({ result: "pass", jobId: ids.old });
        expect(r.body.summary).toEqual({ tests: 5, passed: 3, failed: 2, notRun: 0 });
    });

    it("opens a failed test's evidence: the request it sent and the response it got; a passed test has none", async () => {
        const r = await get(`/api/projects/${pid}/workspace/api/outcome`);
        // Every call the test made is listed too (reports-9: a multi-call test's steps are each of its calls).
        expect(rows(r.body, "GET /health")[0].evidence).toEqual({ request: { method: "GET", path: "/health", query: null, body: null }, calls: ["send GET /health."], response: { statuses: [500], reason: "Server error: GET /health returned 500" } });
        const order = rows(r.body, "POST /orders")[0];
        expect(order.evidence.request).toMatchObject({ method: "POST", path: "/orders" });
        expect(order.evidence.response.statuses).toEqual([201]);
        expect(order.evidence.response.reason).toContain('the field "total" is missing');
        for (const t of (r.body.tests as any[]).filter((x) => x.result === "pass")) expect(t.evidence).toBeNull();
    });

    it("holds only this agent's items: no other agent's tests or findings, no pages, page checks or test cases", async () => {
        const r = await get(`/api/projects/${pid}/workspace/api/outcome`);
        expect(Object.keys(r.body).sort()).toEqual(["findings", "headline", "notTested", "problems", "runs", "summary", "tests", "title"]);
        expect(rows(r.body, "GET /admin")).toEqual([]);
        expect(rows(r.body, "GET /slow")).toEqual([]);
        expect((r.body.findings as any[]).map((f) => f.testId)).toEqual([tests.health]);
    });

    it("shows verified findings only, with what was expected and what happened", async () => {
        const r = await get(`/api/projects/${pid}/workspace/api/outcome`);
        expect(r.body.findings).toHaveLength(1);
        expect(r.body.findings[0]).toMatchObject({ id: ids.verified, testId: tests.health, endpoint: "GET /health", state: "confirmed", stateLabel: "Confirmed", severity: "high", expected: "Answers 200 with the health document.", observed: "Answered 500." });
    });

    it("answers one run's part with ?run=, a stopped run's items included; another agent's run is a 404", async () => {
        const first = await get(`/api/projects/${pid}/workspace/api/outcome?run=${ids.first}`);
        expect(first.status).toBe(200);
        expect(first.body.runs).toBe(1);
        expect(keys(first.body)).toEqual(["POST /orders", "GET /users/{id}"]);
        expect(rows(first.body, "GET /users/{id}")[0]).toMatchObject({ result: "pass", contract: "matches" });
        expect(first.body.findings).toEqual([]);
        const stopped = await get(`/api/projects/${pid}/workspace/api/outcome?run=${ids.second}`);
        expect(keys(stopped.body)).toEqual(["GET /health", "GET /users/{id}"]);
        expect(stopped.body.findings.map((f: any) => f.id)).toEqual([ids.verified]);
        expect((await get(`/api/projects/${pid}/workspace/api/outcome?run=${ids.security}`)).status).toBe(404);
    });

    it("gives the card the same line the Outcome tab says, and none before a run", async () => {
        const ws = await get(`/api/projects/${pid}/workspace`);
        expect(ws.body.agents.find((a: any) => a.id === "api").headline).toBe("2 API calls have a problem. 3 of 5 checks passed");
        expect((await get(`/api/projects/${pid}/workspace/api/outcome`)).body.headline).toBe("2 API calls have a problem. 3 of 5 checks passed");
        const bare = platform.repo.createProject({ name: "No runs", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(bare, ["api"], "test");
        const empty = await get(`/api/projects/${bare}/workspace`);
        expect(empty.body.agents[0]).toMatchObject({ id: "api", status: "needs-input", headline: null });
        expect((await get(`/api/projects/${bare}/workspace/api/outcome`)).body).toEqual({ runs: 0, title: "No API call was tested", headline: "No API call was tested", summary: { tests: 0, passed: 0, failed: 0, notRun: 0 }, tests: [], findings: [], problems: [], notTested: [] });
    });
});

/** Sheet 28: the latest API report on the Workspace, every run's own report, and the report as a file (HTML or PDF, as the project report). */
describe("the API report", () => {
    const raw = (url: string) => app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });

    it("?run=latest is the newest finished run, saying which run it is; a going run is passed over", async () => {
        const going = await job("api", "VALIDATING");
        try {
            const r = await get(`/api/projects/${pid}/workspace/api/outcome?run=latest`);
            expect(r.status).toBe(200);
            // The stopped run 2 is the newest finished one: number 3 of the API agent's runs (the older exploration counts as run 1).
            expect(r.body.run).toMatchObject({ jobId: ids.second, number: 3, status: "FAILED" });
            expect(keys(r.body)).toEqual(["GET /health", "GET /users/{id}"]);
            // What each test got back, for the "actual" of the report and the Workspace card.
            expect(rows(r.body, "GET /health")[0].answered).toEqual([500]);
            expect((await get(`/api/projects/${pid}/workspace/api/outcome?run=${ids.first}`)).body.run).toMatchObject({ jobId: ids.first, number: 2, status: "COMPLETED" });
            // An older run, made before the API agent had its own runs, opens its own report too.
            const old = await get(`/api/projects/${pid}/workspace/api/outcome?run=${ids.old}`);
            expect(old.body.run).toMatchObject({ jobId: ids.old, number: 1 });
            expect(keys(old.body)).toEqual(["GET /items/{id}"]);
        } finally {
            platform.repo.setJobStatus(going, "FAILED", "Cancelled");
        }
        const bare = platform.repo.createProject({ name: "No runs yet", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(bare, ["api"], "test");
        expect((await get(`/api/projects/${bare}/workspace/api/outcome?run=latest`)).status).toBe(404);
    });

    it("downloads one run's report as a web page: the counts, each test with expected and actual, why each failure failed, its findings", async () => {
        const r = await raw(`/api/projects/${pid}/workspace/api/report?run=${ids.first}&format=html`);
        expect(r.statusCode).toBe(200);
        expect(r.headers["content-type"]).toContain("text/html");
        expect(r.headers["content-disposition"]).toMatch(/attachment; filename="api-report-api-store-run-2-\d{4}-\d{2}-\d{2}\.html"/);
        const html = r.body;
        expect(html).toContain("API Store");
        expect(html).toContain("Run 2");
        expect(html).toContain("1 API call has a problem. 2 of 3 checks passed");
        expect(html).toContain("/users/{id}");
        // A failed row: what it expected and what came back, and the contract's difference, escaped.
        expect(html).toMatch(/POST \/orders<\/td>.*HTTP 200<\/td><td>HTTP 201/s);
        expect(html).toContain("the field &quot;total&quot; is missing");
        expect(html).not.toContain("<script");
        // Only that run: not run 2's health test.
        expect(html).not.toContain("/health");
    });

    it("the report of every run together; another agent's run or an unknown one is a 404", async () => {
        const all = await raw(`/api/projects/${pid}/workspace/api/report`);
        expect(all.statusCode).toBe(200);
        expect(all.body).toContain("All runs");
        expect(all.body).toContain("2 API calls have a problem. 3 of 5 checks passed");
        expect(all.body).toContain("Answered 500.");
        expect((await raw(`/api/projects/${pid}/workspace/api/report?run=${ids.security}`)).statusCode).toBe(404);
        expect((await raw(`/api/projects/${pid}/workspace/api/report?run=nope`)).statusCode).toBe(404);
        expect((await raw(`/api/projects/${pid}/workspace/api/report?format=doc`)).statusCode).toBe(400);
        // A download, as the project report: who may export reports.
        expect(permissionRuleFor("GET", "/api/projects/:id/workspace/api/report")).toBe("ai_studio.reports.export");
    });
});

/**
 * AI-2 (MM-LIVE api2, 2026-11-29): the run found 45 calls and tested 19, yet its report named none of the others; and a failed status
 * check said what every call of its endpoint answered ("HTTP 200, 401") and "expected 2, got 4" instead of the status it got.
 */
describe("what a run did not test, and a failed test's own answer", () => {
    let project = "";
    let run = "";
    let cart = "";
    beforeAll(async () => {
        project = platform.repo.createProject({ name: "API gaps", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(project, ["api"], "test");
        const app2 = platform.repo.createApplication(project, "http://127.0.0.1:6534", { ...DEFAULT_JOB_OPTIONS });
        const j = await platform.repo.createJob(project, app2, { ...DEFAULT_JOB_OPTIONS, agentId: "api" as never });
        run = j.id;
        // The events orchestrator.ts 4b writes, worded as the live run's.
        platform.repo.addEvent(run, { stage: "generation", kind: "api_mutating_skipped", message: "Skipped 24 state-changing endpoints (enable allowMutatingApiTests to include them)" } as never);
        platform.repo.addEvent(run, { stage: "generation", kind: "api_endpoint_skipped", message: "GET /api/live/events is not tested: an event stream that never ends: a request test would only time out, so it is not tested here", data: { endpoint: "GET /api/live/events" } } as never);
        platform.repo.addEvent(run, { stage: "generation", kind: "api_cases_capped", message: "POST /api/cart: 2 more checks not generated (limit of 6 per call): handles boundary values for \"note\" without a server error; rejects a body missing required field \"qty\"", data: { endpoint: "POST /api/cart" } } as never);
        platform.repo.addEvent(run, { stage: "generation", kind: "api_workflows_generated", message: "3 API workflow tests generated; 6 state-changing workflows skipped" } as never);
        platform.repo.setJobStatus(run, "COMPLETED");
        const spec = TestSpecSchema.parse({
            testId: "API-001",
            title: "GET /api/admin/orders: succeeds with a valid request",
            kind: "api",
            category: "API",
            steps: [{ action: "request", method: "GET", path: "/api/admin/orders" }, { action: "assertResponse", check: "statusClass", expected: "2xx" }],
        });
        const suite = platform.repo.getOrCreateSuite(project, "API", "api");
        cart = platform.repo.insertTest({ projectId: project, suiteId: suite, jobId: run, spec, framework: "playwright-api", validationStatus: "PENDING", meta: { endpoint: "GET /api/admin/orders", layer: "api" } });
        // Judged the application's (NEEDS_REVIEW): a test that could not be validated is not listed as a problem (bench-practice-4).
        platform.repo.updateTest(cart, { validationStatus: "NEEDS_REVIEW", reason: "2. Request succeeds — Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 2\nReceived: 4" });
        // The run saw 200 (another test, as admin) and 401 (the no-credentials test) for the endpoint; this test itself got 403.
        recordObservations(platform.db, { projectId: project, jobId: run, responses: [{ method: "GET", path: "/api/admin/orders", status: 200, obs: null }, { method: "GET", path: "/api/admin/orders", status: 401, obs: null }] });
        const rel = `${project}/_artifacts/${cart}/attempt-1/responses.json`;
        const saved = await putText(platform.store, rel, JSON.stringify([{ method: "GET", path: "/api/admin/orders", status: 403 }]));
        platform.repo.addArtifact({ projectId: project, jobId: run, testId: cart, kind: "responses", path: rel, size: saved.size });
    });

    it("the outcome and the report say what the newest run left untested, and why", async () => {
        const o = (await get(`/api/projects/${project}/workspace/api/outcome`)).body;
        expect(o.notTested.map((n: any) => n.text)).toEqual([
            "24 API calls and 6 workflows that change data were not tested: “Include API tests that change data” is off in What the agents need.",
            "GET /api/live/events is not tested: an event stream that never ends: a request test would only time out, so it is not tested here.",
            'POST /api/cart: 2 more checks not generated (limit of 6 per call): handles boundary values for "note" without a server error; rejects a body missing required field "qty".',
        ]);
        const html = (await app.inject({ method: "GET", url: `/api/projects/${project}/workspace/api/report?run=${run}&format=html`, headers: { "x-api-key": KEY } })).body;
        expect(html).toContain("24 API calls and 6 workflows that change data were not tested");
        expect(html).toContain("GET /api/live/events is not tested");
    });

    it("a failed test's evidence and report give the status this test got, not every status of its endpoint", async () => {
        const o = (await get(`/api/projects/${project}/workspace/api/outcome`)).body;
        const row = o.tests.find((t: any) => t.testId === cart);
        expect(row.answered).toEqual([200, 401]);
        expect(row.evidence.response.statuses).toEqual([403]);
        const html = (await app.inject({ method: "GET", url: `/api/projects/${project}/workspace/api/report?run=${run}&format=html`, headers: { "x-api-key": KEY } })).body;
        expect(html).toContain("API-001 expected HTTP 2xx from GET /api/admin/orders; it answered HTTP 403.");
        expect(html).toContain("expected HTTP 2xx, got 403");
        expect(html).not.toContain("expected 2, got 4");
        // The full test list says the same: this test got 403.
        expect(html).toMatch(/GET \/api\/admin\/orders<\/td>.*HTTP 2xx<\/td><td>HTTP 403<\/td>/s);
    });

    it("a failure a person marked not a bug is listed with their reason and counted nowhere", async () => {
        const url = `/api/projects/${project}/workspace/api/outcome`;
        expect((await get(url)).body.title).toBe("1 API call has a problem");
        const store = new CandidateFindingStore(platform.sql);
        const t = platform.repo.getTest(cart)!;
        const fake = { status: "failed", failedStepIndex: 1, steps: [{ index: 1, title: "2", status: "failed", error: "failed" }], responses: [], error: "failed" } as unknown as ScriptRun;
        const { finding } = await store.upsert({ projectId: project, jobId: run, testId: cart, finding: executionFinding({ id: t.id, title: t.title, spec: t.spec }, fake) });
        await store.transition(project, finding.id, { to: "not_a_bug", by: "person", actor: { label: "Asha" }, reason: "Only admins may list orders." });
        const o = (await get(url)).body;
        expect(o.title).toBe("Nothing to fix");
        expect(o.problems.map((p: any) => [p.kind, p.what])).toEqual([["dismissed", "A person marked this not a bug: Only admins may list orders."]]);
        const r = (await get(`/api/projects/${project}/workspace/api/report?run=${run}&format=json`)).body;
        expect(r.findings).toEqual([]);
        expect(JSON.stringify(r.limitations)).toContain("Only admins may list orders.");
    });
});

/** Seen live: six signed-in calls answered 401 and read as six application failures; the page said "HTTP 200, 401" for one of them. */
describe("the test account was not signed in", () => {
    it("is one problem of the run, not one failure per call, and the report does not count it against the application", async () => {
        const project = platform.repo.createProject({ name: "Signed out", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(project, ["api"], "test");
        const app2 = platform.repo.createApplication(project, "http://127.0.0.1:6535", { ...DEFAULT_JOB_OPTIONS });
        const run = (await platform.repo.createJob(project, app2, { ...DEFAULT_JOB_OPTIONS, agentId: "api" as never })).id as string;
        platform.repo.setJobStatus(run, "COMPLETED");
        const suite = platform.repo.getOrCreateSuite(project, "API", "api");
        const add = async (k: number, p: string, o: { tag: string; expected: string; auth?: "none"; status: "VALIDATED" | "NEEDS_REVIEW" | "FAILED_VALIDATION" }) => {
            const spec = TestSpecSchema.parse({ testId: `API-00${k}`, title: `GET ${p}: ${o.tag}`, kind: "api", category: "API", tags: ["api", o.tag], preconditions: ["A valid API credential is configured (API_TOKEN)"], steps: [{ action: "request", method: "GET", path: p, ...(o.auth ? { auth: o.auth } : {}) }, { action: "assertResponse", check: "statusClass", expected: o.expected }] });
            const id = platform.repo.insertTest({ projectId: project, suiteId: suite, jobId: run, spec, framework: "playwright-api", validationStatus: "PENDING", meta: { endpoint: `GET ${p}`, layer: "api" } });
            platform.repo.updateTest(id, { validationStatus: o.status, reason: o.status === "VALIDATED" ? null : "2. Request succeeds — Error: expect(received).toBe(expected)\n\nExpected: 2\nReceived: 4" });
            if (o.status === "VALIDATED") return;
            const rel = `${project}/_artifacts/${id}/attempt-1/responses.json`;
            const saved = await putText(platform.store, rel, JSON.stringify([{ method: "GET", path: p, status: 401 }]));
            platform.repo.addArtifact({ projectId: project, jobId: run, testId: id, kind: "responses", path: rel, size: saved.size });
        };
        let k = 0;
        for (const p of ["/api/admin/users", "/api/cart/items", "/api/orders"]) {
            await add(++k, p, { tag: "happy-path", expected: "2xx", status: k % 2 ? "NEEDS_REVIEW" : "FAILED_VALIDATION" });
            await add(++k, p, { tag: "auth", expected: "4xx", auth: "none", status: "VALIDATED" });
        }
        recordObservations(platform.db, { projectId: project, jobId: run, responses: ["/api/admin/users", "/api/cart/items", "/api/orders"].map((path) => ({ method: "GET", path, status: 401, obs: null })) });
        expect((await get(`/api/projects/${project}/workspace/api/outcome`)).body.problems[0].what).toMatch(/^We could not tell why\./);
        // What the run kept says why: the exploration's sign-in failure on the job, then an event of its checks, which is surer.
        platform.repo.db.run("UPDATE generation_jobs SET progress_json = ? WHERE id = ?", JSON.stringify({ ...platform.repo.getJob(run)!.progress, signInFailed: "This page has a captcha at /login-4711; use a saved session." }), run);
        const seen = (await get(`/api/projects/${project}/workspace/api/outcome`)).body;
        expect(seen.problems[0].what).toMatch(/^The sign-in page has a captcha/);
        expect(JSON.stringify(seen)).not.toContain("login-4711");
        platform.repo.addEvent(run, { stage: "validation", kind: "api_token_refused", level: "warn", message: "refused" } as never);
        const o = (await get(`/api/projects/${project}/workspace/api/outcome`)).body;
        expect(o.problems[0].what).toMatch(/^The API did not accept the saved API token/);
        expect(o.problems.map((p: any) => [p.kind, p.title])).toEqual([["sign-in", "The test account was not signed in (3 calls answered 401)"]]);
        expect(o.headline).toBe("Not fully tested: the sign-in did not work. 3 of 6 checks passed");
        const report = (await get(`/api/projects/${project}/workspace/api/report?run=${run}&format=json`)).body;
        expect(report.findings).toEqual([]);
        expect(JSON.stringify(report.limitations)).toMatch(/answered as not signed in.*The API did not accept the saved API token/);
    });

    it("the report lists the failures of one call for one reason as one finding, like the page", async () => {
        const project = platform.repo.createProject({ name: "One cause", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(project, ["api"], "test");
        const app2 = platform.repo.createApplication(project, "http://127.0.0.1:6536", { ...DEFAULT_JOB_OPTIONS });
        const run = (await platform.repo.createJob(project, app2, { ...DEFAULT_JOB_OPTIONS, agentId: "api" as never })).id as string;
        platform.repo.setJobStatus(run, "COMPLETED");
        const suite = platform.repo.getOrCreateSuite(project, "API", "api");
        for (const [k, title] of ["GET /orders: succeeds with a valid request", "Workflow: list → detail (GET /orders → GET /orders/{id})"].entries()) {
            const spec = TestSpecSchema.parse({ testId: `API-00${k + 1}`, title, kind: "api", category: "API", steps: [{ action: "request", method: "GET", path: "/orders" }, { action: "assertResponse", check: "statusClass", expected: "2xx" }] });
            const id = platform.repo.insertTest({ projectId: project, suiteId: suite, jobId: run, spec, framework: "playwright-api", validationStatus: "PENDING", meta: { layer: "api" } });
            platform.repo.updateTest(id, { validationStatus: "NEEDS_REVIEW", reason: "Server error: GET /orders returned 500" });
        }
        const o = (await get(`/api/projects/${project}/workspace/api/outcome`)).body;
        const report = (await get(`/api/projects/${project}/workspace/api/report?run=${run}&format=json`)).body;
        expect(o.problems.map((p: any) => p.title)).toEqual(["Listing orders fails with a server error"]);
        expect(report.findings.map((f: any) => f.title)).toEqual(["Listing orders fails with a server error"]);
    });
});
