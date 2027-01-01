/**
 * The Accessibility Testing Agent's page in a real browser (Agent Workspace W2b, .scratch/agent-workspace/SPEC.md §3):
 * - Outcome: what to fix in one sentence, one row per problem in plain words, worst first; folded: smaller issues, what a person has to look
 *   at, the pages not checked, with no problems and marked not a bug. No health checks, no other agent's run, no test scripts.
 * - Runs: the agent's runs only (the default list); a run opens that run's part only, a stopped run's too.
 * - Setup: the agent's inputs only, with where each is kept.
 * - A project not run yet offers Run; the Workspace card carries the headline; axe passes in light and dark; nothing scrolls sideways at 375 px.
 *
 * Runs are seeded as a check agent's run leaves them (its checks as tests with their results and reasons), so no AI and no exploring
 * browser are needed. Port 7743. Requires web/dist:
 *   node scripts/with-lock.mjs build -- npm run build:web
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/agents/agent-accessibility-ui.test.ts
 * Set W2B_SHOTS=<folder> to write screenshots to <folder>/accessibility/.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { formatA11yAllRules, formatA11yViolations } from "../../../src/engine/a11y/audit.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS, type JobOptions, type JobStatus, type ValidationState } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { routes } from "../../../web/src/lib/router.js";

const PORT = 7743;
const BASE = `http://127.0.0.1:${PORT}`;
const SITE = "http://127.0.0.1:7749";
// Answers the check before a run: with nobody there the page drops its Run link once that check is back.
const site = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><html lang=en><title>Store</title><h1>Store</h1></html>"));
const shots = process.env.W2B_SHOTS;

let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let pid = "";
let fresh = "";
const ids: Record<string, string> = {};
const consoleErrors: string[] = [];

async function project(name: string, agents: string[]): Promise<string> {
    const id = platform.repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
    platform.repo.createApplication(id, SITE, { ...DEFAULT_JOB_OPTIONS });
    const r = await fetch(`${BASE}/api/projects/${id}/testing-agents`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agents }) });
    expect(r.status).toBe(200);
    return id;
}
async function run(agentId: string, status: JobStatus, error?: string, extra: Partial<JobOptions> = {}) {
    const appId = platform.repo.getLatestApplicationPublic(pid)!.id as string;
    const j = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: agentId as never, ...extra });
    platform.repo.setJobStatus(j.id, status, error);
    return j.id as string;
}
const STEP = { accessibility: { action: "assert", check: "a11y", expected: "serious" }, health: { action: "assert", check: "noBrokenLinks" }, vision: { action: "assert", check: "looksRight", expected: "" } } as const;
let n = 0;
function check(jobId: string, type: keyof typeof STEP, at: string, status: ValidationState, reason?: string): string {
    const spec = TestSpecSchema.parse({ testId: `WEB-${String(++n).padStart(3, "0")}`, title: `${type} of ${at}`, kind: "web", category: "Checks", type, steps: [{ action: "navigate", url: at }, STEP[type]] });
    const id = platform.repo.insertTest({ projectId: pid, suiteId: platform.repo.getOrCreateSuite(pid, "Web", "web"), jobId, spec, framework: "playwright", validationStatus: "PENDING", meta: { [type]: true } });
    if (status !== "PENDING") platform.repo.updateTest(id, { validationStatus: status, reason: reason ?? null });
    return id;
}
const audit = (...rules: Array<[string, "critical" | "serious", string, number]>) =>
    formatA11yViolations(rules.map(([id, impact, help, nodes]) => ({ id, impact, help, nodes: Array.from({ length: nodes }, (_, i) => ({ target: [`main > img:nth-child(${i + 1})`] })) })), "serious")!;

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-accessibility-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "test-secret-key-0123456789", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });

    pid = await project("Checks Store", ["accessibility", "ux", "security"]);
    ids.a1 = await run("accessibility", "COMPLETED");
    check(ids.a1, "accessibility", "/", "NEEDS_REVIEW", audit(["image-alt", "critical", "Images must have alternate text", 3], ["color-contrast", "serious", "Elements must meet minimum color contrast ratio thresholds", 5]));
    check(ids.a1, "accessibility", "/about", "VALIDATED");
    check(ids.a1, "accessibility", "/cart", "FAILED_VALIDATION", "Could not open /cart: net::ERR_CONNECTION_REFUSED");
    // Passed the "serious" threshold, with every rule kept: a moderate and a minor issue.
    const lvl = (id: string, impact: string) => ({ id, impact, help: `Help for ${id}`, nodes: [{ target: ["html"] }] });
    // And one item axe could not decide (W3): for a person's check, never an issue.
    check(ids.a1, "accessibility", "/levels", "VALIDATED", formatA11yAllRules([lvl("html-xml-lang-mismatch", "moderate"), lvl("server-side-image-map", "minor")], [lvl("frame-tested", "critical")])!.join("\n"));
    // A person said not a bug.
    const promo = check(ids.a1, "accessibility", "/promo", "NEEDS_REVIEW", audit(["color-contrast", "serious", "Elements must meet minimum color contrast ratio thresholds", 2]));
    const t = platform.repo.getTest(promo)!;
    const store = new CandidateFindingStore(platform.sql);
    const fake = { status: "failed", failedStepIndex: 1, steps: [{ index: 1, title: "2", status: "failed", error: "failed" }], responses: [], error: "failed" } as unknown as ScriptRun;
    const { finding } = await store.upsert({ projectId: pid, jobId: ids.a1, testId: promo, finding: executionFinding({ id: t.id, title: t.title, spec: t.spec }, fake) });
    await store.transition(pid, finding.id, { to: "not_a_bug", by: "person", actor: { label: "Asha" }, reason: "The banner is decorative." });
    ids.a2 = await run("accessibility", "FAILED", "Cancelled");
    check(ids.a2, "accessibility", "/products/travel-mug-with-a-very-long-name-that-wraps", "NEEDS_REVIEW", audit(["label", "serious", "Form elements must have labels", 1]));
    // Another agent's run, with an audit and a health check in it: on neither page.
    ids.sec = await run("security", "COMPLETED");
    check(ids.sec, "accessibility", "/admin", "NEEDS_REVIEW", audit(["label", "critical", "Form elements must have labels", 2]));
    check(ids.sec, "health", "/admin", "NEEDS_REVIEW", "Page health check failed: 1 link on this page is broken (checked 1)\n- [medium] /x returned HTTP 404");
    fresh = await project("Fresh Store", ["accessibility", "ux"]);

    await new Promise<void>((ok, no) => site.once("error", no).listen(7749, "127.0.0.1", ok));
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on("console", (m) => {
        if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(String(e)));
}, 120_000);

afterAll(async () => {
    await browser?.close();
    site.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

async function shot(agent: string, name: string) {
    if (!shots) return;
    fs.mkdirSync(path.join(shots, agent), { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(shots, agent, name), fullPage: true, animations: "disabled" });
}
async function visit(hash: string) {
    await page.goto("about:blank");
    await page.goto(`${BASE}/${hash}`);
    await pwExpect(page.locator("h1").first()).toBeVisible();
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
async function narrow(agent: string, name: string) {
    await page.setViewportSize({ width: 375, height: 800 });
    try {
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        await shot(agent, name);
    } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
    }
}
const tab = (agent: string, name: string) => page.getByRole("navigation", { name: `${agent} sections` }).getByRole("link", { name });

describe("the Accessibility Testing Agent's page", () => {
    it("Outcome: one sentence, one row per problem in plain words, the rest folded; nothing of another agent", async () => {
        await visit(routes.projectAgent(pid, "accessibility"));
        const out = page.getByTestId("accessibility-outcome");
        await pwExpect(out.getByRole("heading", { name: "3 things to fix on 2 pages" })).toBeVisible();
        await pwExpect(page.getByTestId("a11y-checked")).toHaveText("Checked: 5 of the 6 pages found.");
        await pwExpect(page.getByTestId("a11y-incomplete")).toContainText("1 page was not checked");
        const rows = page.getByTestId("a11y-problem");
        await pwExpect(rows.locator("> details > summary")).toHaveText([/^An image has no description\/Critical$/, /^Some text is too faint to read easily\/Serious$/, /^A field has no label\/products\/travel-mug-with-a-very-long-name-that-wrapsSerious$/]);
        // A rule's id and elements are two folds away, and the run it was found in.
        await pwExpect(rows.nth(0).getByText("image-alt", { exact: true })).toBeHidden();
        await axe("accessibility outcome, closed");
        await shot("accessibility", "outcome.png");
        await narrow("accessibility", "outcome-375.png");
        await rows.nth(0).locator("> details > summary").click();
        await pwExpect(rows.nth(0)).toContainText("People using a screen reader do not know what the image shows.");
        await pwExpect(rows.nth(0)).toContainText("What to do: Add an alt text");
        await rows.nth(0).getByText("Technical details").click();
        await pwExpect(rows.nth(0)).toContainText("3 elements, main > img:nth-child(1)");
        await pwExpect(rows.nth(0)).toContainText("1.1.1 Non-text Content (level A)");
        await pwExpect(rows.nth(0).getByRole("link", { name: "Run 1" })).toHaveAttribute("href", routes.projectAgentRun(pid, "accessibility", ids.a1));
        // Every fold opens to as many rows as its label counts.
        const open = async (testId: string, label: string) => {
            const fold = page.getByTestId(testId);
            await fold.getByText(label, { exact: true }).click();
            return fold;
        };
        await pwExpect((await open("a11y-consider", "Smaller things to consider (2)")).getByTestId("a11y-smaller")).toHaveCount(2);
        await pwExpect((await open("a11y-review", "For a person to look at (1)")).getByTestId("a11y-unsure")).toHaveText([/Possible: help for frame-tested/]);
        await pwExpect(await open("a11y-not-checked", "Pages not checked (1)")).toContainText("/cart Could not be checked: Could not open /cart");
        await pwExpect((await open("a11y-clean", "Pages with no problems (1)")).locator("li")).toHaveText(/^\/about/);
        const promo = await open("a11y-dismissed", "Pages marked not a bug (1)");
        await promo.locator("li > details > summary").click();
        await pwExpect(promo).toContainText("A person marked this not a bug: The banner is decorative.");
        await open("a11y-scope", "How the pages were checked");
        const text = (await out.textContent()) ?? "";
        expect(text).not.toMatch(/\/admin|Broken links|Script errors|WEB-\d|Passing|Failing/);
        await axe("accessibility outcome, open");
        await shot("accessibility", "outcome-open.png");
        await narrow("accessibility", "outcome-open-375.png");
    });

    it("Runs: its runs only; a run opens that run's part, a stopped run's too", async () => {
        await tab("Accessibility Testing Agent", "Runs").click();
        await pwExpect(page.getByTestId("agent-runs").locator("li")).toHaveCount(2);
        await page.getByRole("link", { name: "Run 2" }).click();
        await page.waitForURL(`**${routes.projectAgentRun(pid, "accessibility", ids.a2)}`);
        const out = page.getByTestId("accessibility-outcome");
        await pwExpect(out.locator("h3").first()).toHaveText("Run 2");
        await pwExpect(out.getByRole("heading", { name: "1 thing to fix on 1 page" })).toBeVisible();
        await pwExpect(page.getByTestId("a11y-problem")).toHaveCount(1);
        await pwExpect(page.getByTestId("a11y-problem")).toContainText("A field has no label");
        await axe("accessibility run");
        await shot("accessibility", "run.png");
        await narrow("accessibility", "run-375.png");
    });

    it("Setup: its inputs only, with where each is kept", async () => {
        await visit(routes.projectAgent(pid, "accessibility", "settings"));
        const setup = page.getByTestId("agent-setup");
        await pwExpect(setup).toContainText(SITE);
        await pwExpect(setup.getByRole("link", { name: "Settings → General" })).toHaveAttribute("href", routes.projectSettings(pid, "general"));
        await pwExpect(setup.getByRole("link", { name: "Settings → AI keys" })).toBeVisible();
        await pwExpect(setup).not.toContainText(/OpenAPI|Requirements|screen review/);
        await axe("accessibility setup");
        await shot("accessibility", "setup.png");
    });
});

describe("before a run", () => {
    it("its Outcome offers Run, and its Workspace card carries the headline", async () => {
        await visit(routes.projectAgent(fresh, "accessibility"));
        await pwExpect(page.getByTestId("accessibility-outcome").getByRole("link", { name: "Run the agent" })).toHaveAttribute("href", routes.newProject({ project: fresh, agent: "accessibility" }));
        await shot("accessibility", "not-run.png");
        await visit(routes.project(pid));
        await pwExpect(page.locator('.ws-card[data-agent="accessibility"]').getByTestId("agent-headline")).toHaveText("3 things to fix on 2 pages, 5 pages checked, 1 page not checked, 1 page to look at by hand, 1 page marked not a bug");
        await shot("accessibility", "workspace.png");
        expect(consoleErrors).toEqual([]);
    });

    it("Not a bug in the list below counts at once above, closes nothing, and the Projects list says the same line", async () => {
        const t = platform.repo.listTests(pid, { jobId: ids.a2 })[0]!;
        const failed = { status: "failed", failedStepIndex: 1, steps: [{ index: 1, title: "2", status: "failed", error: "failed" }], responses: [], error: "failed" } as unknown as ScriptRun;
        await new CandidateFindingStore(platform.sql).upsert({ projectId: pid, jobId: ids.a2, testId: t.id, finding: executionFinding({ id: t.id, title: t.title, spec: t.spec }, failed) });
        await visit(routes.projectAgent(pid, "accessibility"));
        const out = page.getByTestId("accessibility-outcome");
        await pwExpect(out.getByRole("heading", { name: "3 things to fix on 2 pages" })).toBeVisible();
        const first = page.getByTestId("a11y-problem").first().locator("> details");
        await first.locator("> summary").click();
        const list = page.getByTestId("run-findings");
        await list.locator("summary").first().click();
        const open = list.locator('[data-testid="findings-folded"]:not([data-state="not_a_bug"])');
        await open.locator("> summary").click();
        await open.getByRole("button", { name: "Not a bug" }).click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabel("Why is this not a bug?").fill("The field is hidden.");
        await dialog.getByRole("button", { name: "Not a bug" }).click();
        await pwExpect(out.getByRole("heading", { name: "2 things to fix on 1 page" })).toBeVisible();
        await pwExpect(first).toHaveAttribute("open", "");
        await visit("#/");
        await pwExpect(page.locator(".pk-list li", { hasText: "Checks Store" })).toContainText("Accessibility: 2 things to fix on 1 page, 5 pages checked, 1 page not checked, 1 page to look at by hand, 2 pages marked not a bug");
        expect(consoleErrors).toEqual([]);
    });
});
