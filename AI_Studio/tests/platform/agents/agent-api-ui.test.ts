/**
 * Agent Workspace W2a: the API Testing Agent's page in a real browser (SPEC §3; owner 2026-11-25: "only test the APIs and show results,
 * PASS and FAIL"; 2027-01-01: simple). Outcome: the result in a sentence, one row per problem opening to its request and response, what
 * passed and what was not tested folded; nothing of another agent's, no pages or exploration.
 * A going run shows the API steps only. Runs: its runs only, each opening what that run tested; Setup: its
 * inputs only, with Needs input while the OpenAPI document is missing. Axe with the colour scheme light and dark, no sideways scroll at
 * 375 px. Runs are seeded as the worker leaves them (tests, the API snapshot, findings); no AI and no exploring browser. Port 7611.
 * Screenshots: c4t-scratch/agent-ws/api/. Requires web/dist:
 *   node scripts/with-lock.mjs build -- npm run build:web
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/agents/agent-api-ui.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { CONTRACT_FAILURE_PREFIX } from "../../../src/engine/contracts/check.js";
import { findingFingerprint } from "../../../src/engine/explore/finding.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { recordObservations } from "../../../src/platform/quality/drift-store.js";
import { DEFAULT_JOB_OPTIONS, type JobStatus } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { routes } from "../../../web/src/lib/router.js";

const PORT = 7611;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.resolve(REPO_ROOT, "../../c4t-scratch/agent-ws/api");

let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let pid = "";
let appId = "";
let n = 0;
const jobs: Record<string, string> = {};
const tests: Record<string, string> = {};
const consoleErrors: string[] = [];

async function job(agentId: string, status: JobStatus, error?: string) {
    await new Promise((r) => setTimeout(r, 5));
    const j = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: agentId as never });
    platform.repo.setJobStatus(j.id, status, error);
    return j.id;
}
function test(jobId: string, name: string, endpoint: string, o: { schema?: boolean; meta?: Record<string, unknown>; status: "VALIDATED" | "NEEDS_REVIEW"; reason?: string; kind?: "api" | "web" }) {
    const [method, p] = endpoint.split(" ");
    const spec = TestSpecSchema.parse({ testId: `API-${String(++n).padStart(3, "0")}`, title: `${endpoint}: succeeds with a valid request`, kind: o.kind ?? "api", category: "API", steps: [{ action: "request", method, path: p }, { action: "assertResponse", check: "status", expected: 200 }, ...(o.schema ? [{ action: "assertResponse", check: "matchesSchema", schema: { type: "object" } }] : [])] });
    const id = platform.repo.insertTest({ projectId: pid, suiteId: platform.repo.getOrCreateSuite(pid, "API", "api"), jobId, spec, framework: "playwright-api", validationStatus: "PENDING", meta: { endpoint, ...o.meta } });
    platform.repo.updateTest(id, { validationStatus: o.status, reason: o.reason ?? null });
    tests[name] = id;
}
const answered = (jobId: string, calls: Array<[string, string, number]>) => recordObservations(platform.db, { projectId: pid, jobId, responses: calls.map(([method, p, status]) => ({ method, path: p, status, obs: null })) });

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-api-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "test-secret-key-0123456789", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });

    pid = platform.repo.createProject({ name: "Atlas API", platforms: ["web"], testingModes: ["agent"] }).id as string;
    appId = platform.repo.createApplication(pid, "http://127.0.0.1:7619", { ...DEFAULT_JOB_OPTIONS });
    expect((await fetch(`${BASE}/api/projects/${pid}/testing-agents`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agents: ["api", "security"] }) })).status).toBe(200);

    jobs.first = await job("api", "COMPLETED");
    test(jobs.first, "users", "GET /api/users/{id}", { schema: true, status: "VALIDATED" });
    test(jobs.first, "orders", "POST /api/orders", { schema: true, status: "NEEDS_REVIEW", reason: `${CONTRACT_FAILURE_PREFIX} the field "total" is missing [high]\nHow to fix: update the document` });
    answered(jobs.first, [["GET", "/api/users/42", 200], ["POST", "/api/orders", 201]]);
    jobs.security = await job("security", "COMPLETED");
    test(jobs.security, "admin", "GET /api/admin", { meta: { security: true }, status: "NEEDS_REVIEW", reason: "Missing header" });
    jobs.second = await job("api", "FAILED", "Cancelled");
    test(jobs.second, "health", "GET /api/health", { status: "NEEDS_REVIEW", reason: "Server error: GET /api/health returned 500" });
    answered(jobs.second, [["GET", "/api/health", 500]]);
    const store = new CandidateFindingStore(platform.sql);
    const fid = (
        await store.upsert({
            projectId: pid,
            jobId: jobs.second,
            testId: tests.health,
            finding: {
                objective: null,
                actions: { stepCount: 1 },
                expected: { text: "Answers 200 with the health document.", source: "openapi:GET /api/health" },
                observed: "Answered 500 Internal Server Error.",
                evidence: { screenshots: [], requests: ["GET /api/health -> 500"], console: [] },
                capture: "captured",
                independence: "independent",
                confidence: "high",
                fingerprint: findingFingerprint({ source: "openapi:GET /api/health", expected: "Answers 200 with the health document.", scenario: "health" }),
                modelVersion: null,
                replays: [],
            },
        })
    ).finding.id;
    await store.transition(pid, fid, { to: "verification_pending", by: "engine" });
    await store.transition(pid, fid, { to: "reproduced", by: "engine", set: { severity: "high", confidence: { confidence: "high", factors: [] } as never, attempts: [{ outcome: "failed", error: "500" }, { outcome: "failed", error: "500" }, { outcome: "failed", error: "500" }] } });
    await store.transition(pid, fid, { to: "confirmed", by: "engine" });

    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on("console", (m) => {
        if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(String(e)));
}, 120_000);

afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

async function visit(hash: string) {
    await page.goto("about:blank");
    await page.goto(`${BASE}/${hash}`);
    await pwExpect(page.locator("h1").first()).toBeVisible();
}
async function shot(name: string) {
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(SHOTS, name), fullPage: true, animations: "disabled" });
}
/** Axe with the colour scheme light, then dark (a 400 ms settle: colours ease). */
async function axe(what: string) {
    for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(400);
        const r = await new AxeBuilder({ page }).analyze();
        expect(r.violations.map((v) => `${what} (${scheme}): ${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: null });
}
async function narrow(name: string) {
    await page.setViewportSize({ width: 375, height: 800 });
    try {
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        await shot(name);
    } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
    }
}
const tabs = () => page.getByRole("navigation", { name: "API Testing Agent sections" });
/** The problem rows' titles; the passed checks' addresses, their fold opened. */
const problems = async () => (await pwExpect(page.getByTestId("api-outcome")).toBeVisible(), (await page.getByTestId("api-problem").locator("summary span span:first-child").allTextContents()).map((t) => t.trim()));
async function passed() {
    await page.getByTestId("api-passed").locator("summary").click();
    return (await page.getByTestId("api-passed").locator(".mono").allTextContents()).map((t) => t.trim());
}
/** Nothing of a UI exploration: no page list, exploration tree, browser view, test ideas or page pictures. */
async function noUiExploration() {
    for (const id of ["explore-tree", "explorer-watch", "created-tests", "page-evidence"]) await pwExpect(page.getByTestId(id)).toHaveCount(0);
    const text = (await page.locator(".content").textContent()) ?? "";
    for (const word of ["Explore your application", "Exploring your application", "user journeys", "test ideas", "pages", "Screenshot"]) expect(text).not.toContain(word);
    await pwExpect(page.locator(".content img")).toHaveCount(0);
}

describe("the API Testing Agent's page", () => {
    it("Outcome: the result in a sentence, one row per problem opening to what was sent and came back, the rest folded", async () => {
        await visit(routes.projectAgent(pid, "api"));
        await pwExpect(page.getByTestId("api-outcome")).toBeVisible();
        await pwExpect(page.getByRole("heading", { name: "2 API calls have a problem" })).toBeVisible();
        await pwExpect(page.getByTestId("api-headline")).toHaveText("Checked 3 API calls: 1 of 3 checks passed.");
        // The verified finding is on its problem's row, with its severity: nowhere else.
        expect(await problems()).toEqual(["Reading health fails with a server error", "Creating an order answers differently from the API document"]);
        const health = page.getByTestId("api-problem").first();
        await pwExpect(health).toContainText("GET /api/health");
        await pwExpect(health).toContainText("High");
        await shot("outcome-closed.png");
        await health.locator("summary").first().click();
        await pwExpect(health).toContainText("Tried again: failed the same way 3 of 3 times.");
        await pwExpect(health.getByTestId("api-evidence")).toBeHidden();
        await health.getByText("Technical details").click();
        const ev = health.getByTestId("api-evidence");
        await pwExpect(ev).toContainText("RequestGET /api/health");
        await pwExpect(ev).toContainText("ResponseHTTP 500");
        await pwExpect(ev).toContainText("Server error: GET /api/health returned 500");
        await pwExpect(health.getByTestId("api-finding")).toContainText("Answers 200 with the health document.");
        await pwExpect(health.getByTestId("api-finding")).toContainText("Answered 500 Internal Server Error.");
        await pwExpect(health.getByTestId("api-finding")).toContainText("Confirmed");
        await pwExpect(page.getByTestId("api-passed").locator("summary")).toHaveText("What passed (1)");
        expect(await passed()).toEqual(["/api/users/{id}"]);
        await pwExpect(page.getByTestId("api-passed")).toContainText("the answer matches the API document");
        const text = (await page.locator(".content").textContent()) ?? "";
        for (const other of ["/api/admin", "Missing header", "Test cases", "Passing", "Page speed", "Accessibility"]) expect(text).not.toContain(other);
        // Whether an answer matches the API document is said only where it was checked.
        await pwExpect(page.getByTestId("api-outcome")).not.toContainText("not checked");
        await noUiExploration();
        await axe("api outcome");
        await shot("outcome.png");
        await narrow("outcome-375.png");
    });

    it("the Workspace shows the agent's one result line and opens its page, where each failed call is", async () => {
        await visit(routes.project(pid));
        const report = page.locator('.ws-card[data-agent="api"]');
        // The line its own page says; the failed calls are listed there only.
        await pwExpect(report.getByTestId("agent-headline")).toHaveText("2 API calls have a problem. 1 of 3 checks passed");
        await pwExpect(report).not.toContainText("/api/health");
        await axe("workspace api report");
        await shot("workspace-1280.png");
        await narrow("workspace-375.png");
        await report.getByRole("link", { name: "Open the API Testing Agent" }).click();
        await pwExpect(page.getByTestId("api-outcome")).toContainText("/api/health");
    });

    it("each run's report downloads as a web page or a PDF, of that run only", async () => {
        await visit(routes.projectAgentRun(pid, "api", jobs.first));
        await pwExpect(page.getByTestId("api-outcome")).toBeVisible();
        await page.getByText("Full report, to read or download").click();
        const [html] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download report (web page)" }).click()]);
        expect(html.suggestedFilename()).toMatch(/^api-report-atlas-api-run-1-\d{4}-\d{2}-\d{2}\.html$/);
        const text = fs.readFileSync((await html.path())!, "utf8");
        expect(text).toContain("/api/orders");
        expect(text).not.toContain("/api/health");
        const [pdf] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.getByRole("button", { name: "Download report (PDF)" }).click()]);
        expect(pdf.suggestedFilename()).toMatch(/^api-report-atlas-api-run-1-.*\.pdf$/);
        expect(fs.readFileSync((await pdf.path())!).subarray(0, 4).toString()).toBe("%PDF");
        await shot("run-report-1280.png");
    }, 90_000);

    it("a going run shows the API steps only: finding the calls, writing and running the API tests", async () => {
        jobs.going = await job("api", "VALIDATING");
        platform.repo.setPhase(jobs.going, "discovery", "done");
        try {
            await visit(routes.projectAgentRun(pid, "api", jobs.going));
            const progress = page.getByTestId("api-progress");
            await pwExpect(progress).toBeVisible();
            expect((await progress.locator(".step .name").allTextContents()).map((t) => t.trim())).toEqual(["Finding the app's API calls", "Writing the API tests", "Running the API tests"]);
            await pwExpect(progress.getByRole("button", { name: /Stop/ })).toBeVisible();
            await noUiExploration();
            await axe("api progress");
            await shot("progress.png");
        } finally {
            platform.repo.setJobStatus(jobs.going, "FAILED", "Cancelled");
        }
    });

    it("Runs: its runs only, each opening what that run tested, a stopped run's part included", async () => {
        await visit(routes.projectAgent(pid, "api", "runs"));
        const list = page.getByTestId("agent-runs").locator("li");
        await pwExpect(list).toHaveCount(3);
        await list.nth(2).getByRole("link", { name: "Run 1" }).click();
        await pwExpect(page.getByTestId("agent-run")).toContainText("Run 1");
        expect(await problems()).toEqual(["Creating an order answers differently from the API document"]);
        expect(await passed()).toEqual(["/api/users/{id}"]);
        await axe("api run");
        await shot("run.png");
        await visit(routes.projectAgentRun(pid, "api", jobs.second));
        await pwExpect(page.getByTestId("agent-run")).toContainText("Run 2");
        expect(await problems()).toEqual(["Reading health fails with a server error"]);
        await narrow("run-375.png");
    });

    it("Setup: its own inputs, with Needs input while the OpenAPI document is missing", async () => {
        await visit(routes.projectAgent(pid, "api", "settings"));
        const setup = page.getByTestId("agent-setup");
        await pwExpect(setup.locator(".callout")).toContainText("The API Testing Agent needs the API documentation");
        await pwExpect(setup).toContainText("OpenAPI document");
        await pwExpect(setup).toContainText("API access");
        await pwExpect(setup).toContainText("Calls that change data");
        await pwExpect(setup.getByRole("link", { name: "Requirements" }).first()).toHaveAttribute("href", /requirements\?inputs=open/);
        await axe("api setup");
        await shot("setup.png");
        await narrow("setup-375.png");
        await pwExpect(tabs()).toBeVisible();
        expect(consoleErrors).toEqual([]);
    });
});
