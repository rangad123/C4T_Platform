/**
 * An agent's report on its agent page in a real browser (report/AgentReportView.tsx, report-quality RQ-E):
 * - Outcome: the report is folded below the agent's outcome: its title and summary as the report JSON says; a run's page shows that
 *   run's report; both download as a web page named for the agent, project and run.
 * - A full report (the hand-written sample, served in place of the composed one): the result, the problem as one closed row, what was
 *   checked and what was not; the row and the details open to everything else, with the evidence behind one fold.
 * - The Security outcome shows a finding of the "behaviour" area (functional security checks) with what was expected and found.
 * - axe passes in light and dark, and nothing scrolls sideways at 375 px.
 *
 * Port 7761. Requires web/dist:
 *   node scripts/with-lock.mjs build,browser -- sh -c "npx vite build web && npx vitest run tests/platform/reports/agent-report-ui.test.ts"
 * Set W2B_SHOTS=<folder> to write screenshots to <folder>/report/.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { routes } from "../../../web/src/lib/router.js";
import { sampleReport } from "../../fixtures/agent-report-sample.js";

const PORT = 7761;
const BASE = `http://localhost:${PORT}`;
const SITE = "http://127.0.0.1:7769";
const shots = process.env.W2B_SHOTS;

let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let pid = "";
let run1 = "";
const consoleErrors: string[] = [];

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-report-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "test-secret-key-0123456789", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    pid = platform.repo.createProject({ name: "Report Store", platforms: ["web"], testingModes: ["agent"] }).id as string;
    const appId = platform.repo.createApplication(pid, SITE, { ...DEFAULT_JOB_OPTIONS });
    const r = await fetch(`${BASE}/api/projects/${pid}/testing-agents`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agents: ["accessibility", "security"] }) });
    expect(r.status).toBe(200);
    const j = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "accessibility" as never });
    platform.repo.setJobStatus(j.id, "COMPLETED");
    run1 = j.id;

    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true })).newPage();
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

async function shot(name: string) {
    if (!shots) return;
    fs.mkdirSync(path.join(shots, "report"), { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(shots, "report", name), fullPage: true, animations: "disabled" });
}
async function visit(hash: string) {
    await page.goto("about:blank");
    await page.goto(`${BASE}/${hash}`);
    await pwExpect(page.locator("h1").first()).toBeVisible();
}
/** The agent's page or a run's page with its report opened: it is folded below the results. */
async function visitReport(hash: string) {
    await visit(hash);
    await pwExpect(page.getByTestId("agent-report")).toBeHidden();
    await page.getByText("Full report, to read or download").click();
    await pwExpect(page.getByTestId("agent-report")).toBeVisible();
}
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

describe("an agent's report on its page", () => {
    it("Outcome: the composed report, as its JSON says, folded below the agent's outcome; it downloads as a web page", async () => {
        const json = await (await fetch(`${BASE}/api/projects/${pid}/workspace/accessibility/report`)).json();
        await visitReport(routes.projectAgent(pid, "accessibility"));
        const rep = page.getByTestId("agent-report");
        await pwExpect(rep.locator("#rep-title")).toHaveText(json.title);
        await pwExpect(page.getByTestId("report-summary")).toContainText(json.summary.headline);
        // The agent's own outcome comes first.
        const [a, b] = await Promise.all([rep.boundingBox(), page.getByTestId("accessibility-outcome").boundingBox()]);
        expect(a!.y).toBeGreaterThan(b!.y);
        const [file] = await Promise.all([page.waitForEvent("download"), rep.getByRole("button", { name: "Download report (web page)" }).click()]);
        expect(file.suggestedFilename()).toMatch(/^accessibility-report-report-store-\d{4}-\d{2}-\d{2}\.html$/);
        await axe("composed report");
        await shot("composed-outcome.png");
        await narrow("composed-outcome-375.png");
    });

    it("a run that ends while the page is open, when the checks card comes back, leaves one report on the page", async () => {
        const card = "**/workspace?agent=accessibility";
        await page.route(card, async (route) => {
            const r = await route.fetch();
            const body = await r.json();
            body.agents[0].status = "running";
            await route.fulfill({ response: r, body: JSON.stringify(body) });
        });
        try {
            await visitReport(routes.projectAgent(pid, "accessibility"));
            await pwExpect(page.getByTestId("preflight-check")).toHaveCount(0);
        } finally {
            await page.unroute(card);
        }
        await pwExpect(page.getByTestId("preflight-check")).toBeVisible({ timeout: 15_000 });
        await page.getByText("Full report, to read or download").click();
        await pwExpect(page.getByTestId("agent-report")).toBeVisible();
        await pwExpect(page.getByTestId("agent-report")).toHaveCount(1);
    });

    it("a run's page shows that run's report", async () => {
        await visitReport(routes.projectAgentRun(pid, "accessibility", run1));
        const rep = page.getByTestId("agent-report");
        await pwExpect(rep).toContainText("Run 1");
        const [file] = await Promise.all([page.waitForEvent("download"), rep.getByRole("button", { name: "Download report (web page)" }).click()]);
        expect(file.suggestedFilename()).toMatch(/^accessibility-report-report-store-run-1-\d{4}-\d{2}-\d{2}\.html$/);
    });

    it("a full report: the result, each problem as one closed row, what was checked and what was not; the rest is folded", async () => {
        const full = sampleReport({ agentId: "accessibility" });
        await page.route("**/workspace/accessibility/report?format=json*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(full) }));
        try {
            await visitReport(routes.projectAgent(pid, "accessibility"));
            const rep = page.getByTestId("agent-report");
            await pwExpect(page.getByTestId("report-summary")).toContainText(full.summary.headline);
            await pwExpect(page.getByTestId("report-summary")).toContainText("Likely");
            const order = await rep.evaluate((el) => Array.from(el.querySelectorAll("section[data-testid]")).map((x) => x.getAttribute("data-testid")));
            expect(order).toEqual(["report-summary", "report-findings", "report-next", "report-scope", "report-limits", "report-details"]);
            // The problem is said once, closed; its row opens by keyboard to what it means, what to do, how to see it again and its evidence.
            await pwExpect(rep.getByText("POST /orders leaves out the total")).toHaveCount(1);
            const problem = page.getByTestId("report-finding").first();
            await pwExpect(problem).toContainText("High");
            await pwExpect(problem.getByText("A client that reads the total breaks.")).toBeHidden();
            await problem.locator("summary").first().focus();
            await page.keyboard.press("Enter");
            for (const t of ["A client that reads the total breaks.", "Return the total in every order answer.", "POST /orders with an empty cart"]) await pwExpect(problem.getByText(t)).toBeVisible();
            await pwExpect(problem.getByText("POST /orders → HTTP 200 <script>x</script>")).toBeHidden();
            await problem.getByText("Evidence (2)", { exact: true }).click();
            await pwExpect(problem.getByText("POST /orders → HTTP 200 <script>x</script>")).toBeVisible();
            // Everything else is one fold away.
            const details = page.getByTestId("report-details");
            await pwExpect(details.locator(".rep-table")).toBeHidden();
            await details.getByText("Endpoints", { exact: true }).click();
            await pwExpect(details.locator(".rep-table tbody tr")).toHaveCount(2);
            await details.getByText("All evidence (4)", { exact: true }).click();
            await pwExpect(details.locator("details").filter({ hasText: "All evidence (4)" }).getByText("GET /health → HTTP 200")).toBeVisible();
            await axe("full report");
            await shot("full-report.png");
            await narrow("full-report-375.png");
        } finally {
            await page.unroute("**/workspace/accessibility/report?format=json*");
        }
    });

    it("RQ-FIX2: at 390 px a wide table keeps readable columns and scrolls in its box; a rule-based fact is not \"not confirmed\"; a shared next step is in the problem's row", async () => {
        const base = sampleReport({ agentId: "accessibility" });
        const cols = [{ key: "size", label: "Screen size" }, ...["Same as approved", "Changed", "Pictured, not compared", "Failed", "Layout checked, no problem", "Layout problems", "Could not run or not checked"].map((label, i) => ({ key: `c${i}`, label, align: "right" as const }))];
        const full = sampleReport({
            agentId: "accessibility",
            sections: [...base.sections, { id: "sizes", kind: "coverage", title: "Screen sizes tried", claims: [], table: { columns: cols, rows: [{ cells: { size: "Browser Desktop (1280×800)", c0: 10, c1: 0, c2: 0, c3: 0, c4: 0, c5: 0, c6: 4 } }] } }],
            findings: [{ ...base.findings[0]!, severity: "high", severityLabel: "serious", verified: false, ruleBased: true, stateLabel: null, reproduction: null, confidenceBasis: null, recommendation: null }],
            recommendations: [{ id: "c8", kind: "recommendation", text: "Return the total in every order answer.", evidence: ["req:t1:1"], author: "rules", findingIds: ["f1"] }],
        });
        await page.route("**/workspace/accessibility/report?format=json*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(full) }));
        try {
            await page.setViewportSize({ width: 390, height: 900 });
            await visitReport(routes.projectAgent(pid, "accessibility"));
            const rep = page.getByTestId("agent-report");
            await rep.getByText("Screen sizes tried", { exact: true }).click();
            const table = rep.getByRole("region", { name: "Report table: Screen sizes tried" });
            await pwExpect(table).toBeVisible();
            expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
            // Production had 35–44 px first columns that broke "Screen size" one letter per line.
            expect(await table.locator("th").first().evaluate((th) => th.getBoundingClientRect().width)).toBeGreaterThanOrEqual(70);
            const row = page.getByTestId("report-finding").first();
            await pwExpect(row.locator("summary").first()).toContainText("Serious");
            await row.locator("summary").first().click();
            await pwExpect(row).toContainText("A fixed rule’s result, so it needs no repeat");
            await pwExpect(row).not.toContainText("Not confirmed");
            // The step is said once, in the problem's own row.
            await pwExpect(rep.getByText("Return the total in every order answer", { exact: false })).toHaveCount(1);
            await pwExpect(row.getByText("Return the total in every order answer", { exact: false })).toBeVisible();
            await pwExpect(page.getByTestId("report-next")).toHaveCount(0);
            await shot("rq-fix2-390.png");
        } finally {
            await page.setViewportSize({ width: 1280, height: 900 });
            await page.unroute("**/workspace/accessibility/report?format=json*");
        }
    });

    it("the Security outcome shows a finding of its behaviour checks with what was expected and found", async () => {
        const check = { testId: "t-b1", testKey: "SEC-001", title: "GET /api/me returns no password or other sign-in secret", problemTitle: "GET /api/me returns a password or another sign-in secret", where: ["GET /api/me"], notAgain: null, area: "behaviour", layer: "api", result: "problem", reason: "The answer carried a password hash.", finding: { id: "f-b1", state: "confirmed", label: "Confirmed", verified: true }, severity: "high", problems: [], requested: [], jobId: run1, dismissed: null };
        const finding = { id: "f-b1", testId: "t-b1", testKey: "SEC-001", title: check.problemTitle, area: "behaviour", label: "Confirmed", severity: "high", expected: "No secret in an API answer", observed: "passwordHash was in the answer", steps: ["Sign in", "Read the answer"], reproduced: { same: 2, of: 2 } };
        const outcome = { runs: 1, checks: [check], findings: [finding], counts: { critical: 0, high: 1, medium: 0, low: 0, notVerified: 0 } };
        await page.route("**/workspace/security/outcome*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(outcome) }));
        try {
            await visit(routes.projectAgent(pid, "security"));
            const problem = page.getByTestId("security-problem");
            await pwExpect(problem).toContainText("GET /api/me returns a password or another sign-in secret");
            await pwExpect(problem).toContainText("Application behaviour");
            await pwExpect(problem.getByTestId("security-finding")).toContainText("No secret in an API answer");
            await pwExpect(problem.getByTestId("security-finding")).toContainText("passwordHash was in the answer");
            await pwExpect(problem.getByTestId("security-finding")).toContainText("Confirmed");
        } finally {
            await page.unroute("**/workspace/security/outcome*");
        }
    });

    it("logged no browser errors", () => {
        expect(consoleErrors).toEqual([]);
    });
});
