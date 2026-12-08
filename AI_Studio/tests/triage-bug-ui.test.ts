/**
 * The bug page of a Bug Triage project (#/projects/:id/triage/:bugId): the report, then the values as filed beside the values after AI
 * triage with the AI's reasons (rows follow the project's Triage options, no Accept or Reject anywhere), the decision bar
 * shows only the moves the server allows, Approve says what it still needs, each control sends the decision the contract names, notes
 * and retesters are asked for, a Jira key is checked before it is sent, and the page is axe-clean and fits a 390 px phone. The bug's
 * reads and decisions are browser routes standing in for the triage API (the server's own rules are tested by the route tests).
 * Port 9730. Requires `web/dist` (vite build).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../src/config.js";
import { bootstrap, type Platform } from "../src/platform/bootstrap.js";
import { buildServer } from "../src/platform/server.js";
import { DEFAULT_TRIAGE_SETTINGS, type TriageOption } from "../src/platform/triage/types.js";
import type { BugDetail, DecisionInput } from "../web/src/features/triage/types.js";

const PORT = 9730;
const BASE = `http://localhost:${PORT}`;
let browser: Browser;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let dataDir = "";
let projectId = "";

const DEV = { id: "u-dev", name: "Dana Dev" };
const QA = { id: "u-qa", name: "Quinn QA" };

function bug(over: Partial<BugDetail> = {}, options: Partial<Record<TriageOption, boolean>> = {}): BugDetail {
    return {
        id: "bug-1",
        ref: "BUG-1",
        number: 1,
        externalRef: "JR-77",
        source: "manual",
        title: "Checkout button does nothing",
        category: "functional",
        severity: "high",
        priority: null,
        status: "ai_analysed",
        assignee: null,
        aiConfidence: 82,
        duplicateOf: null,
        changed: false,
        analysed: true,
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:00.000Z",
        description: "Pressing Pay on the checkout page does nothing.",
        steps: "1. Add an item\n2. Open checkout\n3. Press Pay",
        expected: "The order is placed",
        actual: "Nothing happens",
        environment: "Chrome 120 / Windows 11",
        area: "Checkout",
        reporter: "A tester",
        rootCause: "The click handler is not bound.",
        filed: { category: "functional", severity: "low", priority: null },
        why: { severity: "Customers cannot pay.", rootCause: "The button has no listener in the page script." },
        retester: null,
        jira: null,
        decisions: [],
        retestRounds: [],
        allowedActions: ["EDIT", "SET_CATEGORY", "SET_SEVERITY", "SET_PRIORITY", "APPROVE", "ASSIGN", "REQUEST_INFO", "NOT_A_BUG", "EXTERNAL_ISSUE"],
        approveMissing: [],
        settings: { sources: [...DEFAULT_TRIAGE_SETTINGS.sources], options: { ...DEFAULT_TRIAGE_SETTINGS.options, ...options } },
        ...over,
    };
}

interface Stub {
    page: Page;
    /** Decision bodies the page sent, in order. */
    decisions: DecisionInput[];
    jiraLinks: unknown[];
}

/**
 * Opens the bug page with `detail` as the server's read. `answer` gives the reply to a decision (default: the same bug); a string is
 * sent as a 400 refusal with that sentence.
 */
async function open(detail: BugDetail, answer: (d: DecisionInput) => BugDetail | string = () => detail, viewport = { width: 1280, height: 900 }): Promise<Stub> {
    const page = await (await browser.newContext({ viewport })).newPage();
    const stub: Stub = { page, decisions: [], jiraLinks: [] };
    await page.route(`**/api/projects/${projectId}/triage/**`, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const rest = url.pathname.split("/triage/")[1]!;
        if (rest === "assignees") return route.fulfill({ json: { people: [DEV, QA] } });
        if (rest === "bugs/bug-1" && req.method() === "GET") return route.fulfill({ json: detail });
        if (rest === "bugs/bug-1/decisions") {
            const body = req.postDataJSON() as DecisionInput;
            stub.decisions.push(body);
            const r = answer(body);
            return typeof r === "string" ? route.fulfill({ status: 400, json: { error: r } }) : route.fulfill({ json: r });
        }
        if (rest === "bugs/bug-1/jira") return route.fulfill({ status: 409, json: { error: "Connect Jira in Integrations first." } });
        if (rest === "bugs/bug-1/jira/link") {
            stub.jiraLinks.push(req.postDataJSON());
            return route.fulfill({ json: { ...detail, jira: { key: "ABC-12", url: null, status: null, checkedAt: null, error: null } } });
        }
        return route.continue();
    });
    await page.goto(`${BASE}/#/projects/${projectId}/triage/bug-1?tab=triaged`);
    await pwExpect(page.getByRole("heading", { level: 1, name: /BUG-1/ })).toBeVisible();
    return stub;
}

const bar = (page: Page) => page.getByTestId("decision-bar");

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the web UI first");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-bug-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    projectId = platform.repo.createProject({ name: "Shop bugs" }).id as string;
    platform.db.run("UPDATE projects SET project_type = 'triage' WHERE id = ?", projectId);
    browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("Bug page", () => {
    it("shows the report and the triage block with all options on, and leaves out a row or section whose option is off", async () => {
        const all = await open(bug());
        for (const h of ["Bug report", "Triage", "Developer assignment", "History", "Jira"]) await pwExpect(all.page.getByRole("heading", { level: 2, name: h, exact: true })).toBeVisible();
        await pwExpect(all.page.getByTestId("triage-result").locator("tbody tr")).toHaveCount(5);
        await all.page.context().close();

        const some = await open(bug({}, { description: false, duplicates: false, rootCause: false, assignment: false, severity: false }));
        await pwExpect(some.page.getByRole("heading", { level: 2, name: "Developer assignment", exact: true })).toHaveCount(0);
        await pwExpect(some.page.getByTestId("triage-result").locator("tbody tr")).toHaveCount(2);
        for (const f of ["category", "priority"]) await pwExpect(some.page.locator(`[data-field=${f}]`)).toBeVisible();
        // The report is the bug itself: it shows whatever the options.
        for (const h of ["Bug report", "Triage", "History", "Jira"]) await pwExpect(some.page.getByRole("heading", { level: 2, name: h, exact: true })).toBeVisible();
        await some.page.context().close();
    });

    it("shows only the moves the server allows", async () => {
        const { page } = await open(bug({ status: "fixed", allowedActions: ["SEND_RETEST", "REQUEST_INFO"] }));
        await pwExpect(bar(page).getByRole("button")).toHaveText(["Send for retest", "Ask for information"]);
        await page.context().close();
    });

    it("keeps Approve switched off with the server's reason while priority and assignee are missing, and sends nothing", async () => {
        const { page, decisions } = await open(bug({ approveMissing: ["priority", "assignee"] }));
        const approve = bar(page).getByRole("button", { name: "Approve triage" });
        await pwExpect(approve).toHaveAttribute("aria-disabled", "true");
        await approve.focus();
        await pwExpect(page.getByText("Set the priority and assignee first.")).toBeVisible();
        await approve.click({ force: true });
        expect(decisions).toEqual([]);
        await page.context().close();

        // Nothing missing by the server's word (Developer assignment off: no assignee control), so Approve does not wait for one.
        const noAssign = await open(bug({ priority: "P1", approveMissing: [] }, { assignment: false }));
        const approveNow = bar(noAssign.page).getByRole("button", { name: "Approve triage" });
        await pwExpect(approveNow).toBeVisible();
        await pwExpect(approveNow).not.toHaveAttribute("aria-disabled", "true");
        await noAssign.page.context().close();
    });

    it("shows the server's refusal as given", async () => {
        const { page, decisions } = await open(bug({ priority: "P1", assignee: DEV }), () => "Choose who will fix it first.");
        await bar(page).getByRole("button", { name: "Approve triage" }).click();
        await pwExpect(bar(page).getByRole("alert")).toHaveText("Choose who will fix it first.");
        expect(decisions).toEqual([{ action: "APPROVE" }]);
        await page.context().close();
    });

    it("shows each value as filed beside its value after AI triage, with the AI's reason, and offers no Accept or Reject", async () => {
        const { page } = await open(bug({ duplicateOf: { id: "bug-0", ref: "BUG-0" }, why: { severity: "Customers cannot pay.", duplicateOf: "Same page and same result." } }));
        const row = (f: string) => page.locator(`[data-field=${f}]`);
        await pwExpect(row("severity").locator("td").first()).toHaveText("Low");
        await pwExpect(row("severity").getByLabel("Change severity")).toHaveValue("high");
        await pwExpect(row("severity").getByText("Customers cannot pay.")).toBeVisible();
        await pwExpect(row("category").locator("td").first()).toHaveText("Functional");
        await pwExpect(row("priority").locator("td").first()).toHaveText("Not set");
        await pwExpect(row("rootCause").locator("td").last()).toHaveText("The click handler is not bound.");
        await pwExpect(row("duplicateOf").getByRole("link", { name: "BUG-0" })).toHaveAttribute("href", `#/projects/${projectId}/triage/bug-0`);
        await pwExpect(row("duplicateOf").getByText("Same page and same result.")).toBeVisible();
        await pwExpect(page.getByRole("button", { name: /^(Accept|Reject)/ })).toHaveCount(0);
        await pwExpect(page.getByText(/AI suggests|AI agrees|Set by the|Evidence|confident/)).toHaveCount(0);
        await pwExpect(page.getByText("Not analysed by the AI yet.", { exact: false })).toHaveCount(0);
        await page.context().close();

        // Without edit rights the values are text; before the first analysis the page says so.
        const fresh = await open(bug({ analysed: false, why: {}, allowedActions: [] }));
        await pwExpect(fresh.page.locator("[data-field=severity] .bug-value")).toHaveText("High");
        await pwExpect(fresh.page.getByText("Not analysed by the AI yet.", { exact: false })).toBeVisible();
        await fresh.page.context().close();
    });

    it("changing the priority and assigning a person send SET_PRIORITY and ASSIGN", async () => {
        const { page, decisions } = await open(bug());
        await page.getByLabel("Change priority").selectOption("P1");
        await page.getByLabel("Assign to").selectOption(DEV.id);
        await page.getByRole("button", { name: "Assign", exact: true }).click();
        expect(decisions).toEqual([
            { action: "SET_PRIORITY", value: "P1" },
            { action: "ASSIGN", assigneeId: DEV.id },
        ]);
        await page.context().close();
    });

    it("asks who retests before sending for retest", async () => {
        const fixed = bug({ status: "fixed", assignee: DEV, allowedActions: ["SEND_RETEST"] });
        const { page, decisions } = await open(fixed, () => ({ ...fixed, status: "retesting", retester: QA, allowedActions: ["VERIFY", "REOPEN"] }));
        await bar(page).getByRole("button", { name: "Send for retest" }).click();
        const dialog = page.getByRole("dialog", { name: "Send for retest" });
        await dialog.getByRole("button", { name: "Send for retest" }).click();
        await pwExpect(dialog.getByText("Choose who will retest it.")).toBeVisible();
        expect(decisions).toEqual([]);
        await dialog.getByLabel("Retester").selectOption(QA.id);
        await dialog.getByRole("button", { name: "Send for retest" }).click();
        await pwExpect(dialog).toHaveCount(0);
        expect(decisions).toEqual([{ action: "SEND_RETEST", retesterId: QA.id }]);
        await pwExpect(bar(page).getByRole("button")).toHaveText(["Passed retest", "Reopen"]);
        await page.context().close();
    });

    it("needs a note to reopen", async () => {
        const retesting = bug({ status: "retesting", assignee: DEV, retester: QA, allowedActions: ["VERIFY", "REOPEN"] });
        const { page, decisions } = await open(retesting, () => ({ ...retesting, status: "reopened", allowedActions: [] }));
        await bar(page).getByRole("button", { name: "Reopen" }).click();
        const dialog = page.getByRole("dialog", { name: "Reopen" });
        await dialog.getByRole("button", { name: "Reopen" }).click();
        await pwExpect(dialog.getByText("Write a note first.")).toBeVisible();
        expect(decisions).toEqual([]);
        await dialog.getByLabel("Why is it being reopened?").fill("Still fails on Safari");
        await dialog.getByRole("button", { name: "Reopen" }).click();
        await pwExpect(dialog).toHaveCount(0);
        expect(decisions).toEqual([{ action: "REOPEN", note: "Still fails on Safari" }]);
        await page.context().close();
    });

    it("checks a Jira key before linking it", async () => {
        const { page, jiraLinks } = await open(bug());
        const key = page.getByLabel("Jira key");
        await key.fill("checkout");
        await page.getByRole("button", { name: "Link existing" }).click();
        await pwExpect(page.getByText("Enter a Jira key like ABC-123.")).toBeVisible();
        expect(jiraLinks).toEqual([]);
        await key.fill("abc-12");
        await page.getByRole("button", { name: "Link existing" }).click();
        await pwExpect(page.getByText("ABC-12", { exact: true })).toBeVisible();
        expect(jiraLinks).toEqual([{ key: "ABC-12" }]);
        await page.context().close();
    });

    it("lines up Create Jira issue, the key and Link existing on the input's bottom, also while the key's message shows", async () => {
        const { page } = await open(bug());
        const bottom = async (name: string) => {
            const el = name === "input" ? page.getByLabel("Jira key") : page.getByRole("button", { name, exact: true });
            const b = (await el.boundingBox())!;
            return b.y + b.height;
        };
        const check = async () => {
            const input = await bottom("input");
            expect(Math.abs((await bottom("Create Jira issue")) - input)).toBeLessThanOrEqual(1);
            expect(Math.abs((await bottom("Link existing")) - input)).toBeLessThanOrEqual(1);
        };
        // The heights change when the web font arrives; measure the page as people see it.
        await page.evaluate(() => document.fonts.ready);
        await check();
        await page.getByLabel("Jira key").fill("checkout");
        await page.getByRole("button", { name: "Link existing" }).click();
        await pwExpect(page.getByText("Enter a Jira key like ABC-123.")).toBeVisible();
        await check();
        await page.context().close();
    });

    it("shows a Jira refusal in the Jira section, not in the decision bar", async () => {
        const { page } = await open(bug());
        await page.getByRole("button", { name: "Create Jira issue" }).click();
        await pwExpect(page.locator("section", { has: page.getByRole("heading", { name: "Jira", exact: true }) }).getByRole("alert")).toHaveText("Connect Jira in Integrations first.");
        await pwExpect(bar(page).getByRole("alert")).toHaveCount(0);
        await page.context().close();
    });

    it("keeps the dashboard's query on the back link", async () => {
        const { page } = await open(bug());
        await pwExpect(page.getByRole("link", { name: "Back to bug triage" })).toHaveAttribute("href", `#/projects/${projectId}/triage?tab=triaged`);
        await page.context().close();
    });

    it("is axe-clean in light and dark", async () => {
        const { page } = await open(bug({ decisions: [{ id: "d1", action: "SET_SEVERITY", fromValue: "medium", toValue: "high", note: null, actor: DEV, createdAt: "2026-12-01T11:00:00.000Z" }] }));
        for (const scheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme: scheme });
            await page.waitForTimeout(400);
            const r = await new AxeBuilder({ page }).analyze();
            expect(r.violations.map((v) => `${scheme}: ${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);
        }
        await page.context().close();
    });

    it("fits a 390 px phone, with the decision bar in the flow", async () => {
        const { page } = await open(bug(), undefined, { width: 390, height: 844 });
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        expect(await bar(page).evaluate((el) => getComputedStyle(el).position)).toBe("static");
        await page.context().close();
    });
});
