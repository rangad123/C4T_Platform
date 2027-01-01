/**
 * The bug page of a Bug Triage project (#/projects/:id/triage/:bugId): sections follow the project's Triage options, the decision bar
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
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { DEFAULT_TRIAGE_SETTINGS, type TriageOption } from "../../../src/platform/triage/types.js";
import type { BugDetail, Decision, DecisionInput, Rec } from "../../../web/src/features/triage/types.js";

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
        runSet: { category: false, severity: false, priority: false, rootCause: false },
        description: "Pressing Pay on the checkout page does nothing.",
        steps: "1. Add an item\n2. Open checkout\n3. Press Pay",
        expected: "The order is placed",
        actual: "Nothing happens",
        environment: "Chrome 120 / Windows 11",
        area: "Checkout",
        reporter: "A tester",
        rootCause: null,
        retester: null,
        jira: null,
        recommendations: [
            { id: "rec-sum", kind: "summary", value: { text: "The Pay button has no effect." }, rationale: "From the steps.", evidence: [{ type: "bug", id: "bug-1", field: "actual", quote: "Nothing happens" }], confidence: 80, state: "proposed", model: "m", promptVersion: "1", createdAt: "2026-12-01T10:01:00.000Z" },
            { id: "rec-sev", kind: "severity", value: { severity: "critical" }, rationale: "Customers cannot pay.", evidence: [], confidence: 90, state: "proposed", model: "m", promptVersion: "1", createdAt: "2026-12-01T10:01:00.000Z" },
            { id: "rec-rc", kind: "root_cause", value: { hypothesis: "The click handler is not bound.", component: "checkout form" }, rationale: null, evidence: [], confidence: 60, state: "proposed", model: "m", promptVersion: "1", createdAt: "2026-12-01T10:01:00.000Z" },
        ],
        matches: [{ id: "m-1", candidate: { id: "bug-0", ref: "BUG-0", title: "Pay does not work", status: "assigned" }, kind: "likely", method: "system", confidence: 74, explanation: "Same page and same result.", signals: ["same area"], state: "proposed" }],
        decisions: [],
        retestRounds: [],
        history: { signals: [] },
        seenElsewhere: [{ projectId: "p-2", projectName: "Shop app", bugId: "b-9", ref: "BUG-9", title: "Pay button broken", status: "fixed" }],
        plan: { missingInfo: [], nextSteps: ["Check the console for errors."] },
        suggestedAssignee: { ...DEV, reason: "Fixed 4 functional bugs." },
        allowedActions: ["EDIT", "SET_CATEGORY", "SET_SEVERITY", "SET_PRIORITY", "ACCEPT_RECOMMENDATION", "REJECT_RECOMMENDATION", "ACCEPT_MATCH", "REJECT_MATCH", "APPROVE", "ASSIGN", "REQUEST_INFO", "NOT_A_BUG", "EXTERNAL_ISSUE"],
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
    await page.goto(`${BASE}/#/projects/${projectId}/triage/bug-1?tab=critical`);
    await pwExpect(page.getByRole("heading", { level: 1, name: /BUG-1/ })).toBeVisible();
    return stub;
}

const bar = (page: Page) => page.getByTestId("decision-bar");
/** One of the page's folded parts, by the start of its title. */
const fold = (page: Page, title: RegExp) => page.locator(".bug-fold", { has: page.getByRole("heading", { level: 2, name: title }) });
const openFold = (page: Page, title: RegExp) => fold(page, title).locator("summary").first().click();
/** Opens the reasons for each value and the controls to change one. */
const openValues = (page: Page) => page.getByText("Reasons, or change a value").click();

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
    it("says the verdict and the decision first and folds the rest; a part whose option is off is not there, but the report always is", async () => {
        const all = await open(bug({ priority: "P1", plan: { missingInfo: ["App version"], nextSteps: ["Check the console for errors."] } }));
        const headings = all.page.locator(".bug-page").getByRole("heading", { level: 2 });
        await pwExpect(headings).toHaveText(["High severity, priority P1, category Functional", "Decision", "Possible duplicates (1)", "The bug report", "Missing information (1)", "Summary, likely cause and next steps", "Jira"]);
        // Only the part that waits for a decision is open.
        await pwExpect(all.page.locator(".bug-fold > details[open]")).toHaveCount(1);
        await pwExpect(fold(all.page, /^Possible duplicates/)).toContainText("1 to decide, 1 in other projects");
        await pwExpect(all.page.getByText("Pressing Pay on the checkout page does nothing.")).toBeHidden();
        await openFold(all.page, /^The bug report/);
        await pwExpect(all.page.getByText("Pressing Pay on the checkout page does nothing.")).toBeVisible();
        await openFold(all.page, /^Summary, likely cause/);
        await pwExpect(all.page.getByText("Assistance only")).toBeVisible();
        await pwExpect(all.page.getByText("Seen in other projects")).toBeVisible();
        await pwExpect(all.page.getByText("No history yet.")).toBeVisible();
        await all.page.context().close();

        // Before any triage run nothing was looked for, so it does not say "No duplicates found" (audit r4-walk-10); the report is open.
        const fresh = await open(bug({ analysed: false, matches: [], seenElsewhere: [], recommendations: [], status: "new" }));
        await pwExpect(fresh.page.getByText("AI triage has not analysed this bug yet.")).toBeVisible();
        await pwExpect(fresh.page.getByText("Duplicates: not checked yet.", { exact: false })).toBeVisible();
        await pwExpect(fresh.page.getByText("No duplicates found.")).toHaveCount(0);
        await pwExpect(fresh.page.getByText("Pressing Pay on the checkout page does nothing.")).toBeVisible();
        await fresh.page.context().close();

        const some = await open(bug({}, { description: false, duplicates: false, rootCause: false, assignment: false, severity: false }));
        await pwExpect(some.page.locator(".bug-page").getByRole("heading", { level: 2 })).toHaveText(["Category Functional", "Decision", "The bug report", "Jira"]);
        await pwExpect(some.page.getByLabel("Assign to")).toHaveCount(0);
        await pwExpect(some.page.locator("[data-column=Severity]")).toHaveCount(0);
        await pwExpect(some.page.locator("[data-column=Category]")).toHaveCount(1);
        await pwExpect(some.page.locator("[data-column=Priority]")).toHaveCount(1);
        await some.page.context().close();
    });

    it("opens the controls when Approve waits for a value nobody suggested", async () => {
        const waiting = await open(bug({ approveMissing: ["priority", "assignee"] }));
        await pwExpect(waiting.page.getByLabel("Change priority")).toBeVisible();
        await waiting.page.context().close();
        const set = await open(bug({ priority: "P1", approveMissing: ["assignee"] }));
        await pwExpect(set.page.getByLabel("Change priority")).toBeHidden();
        await set.page.context().close();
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

    it("accepting the AI severity sends that recommendation and shows the server's answer", async () => {
        const accepted = bug({ severity: "critical", status: "in_review" });
        accepted.recommendations = accepted.recommendations.map((r) => (r.id === "rec-sev" ? { ...r, state: "accepted" } : r));
        const { page, decisions } = await open(bug(), () => accepted);
        const suggestion = page.locator("[data-suggestion=Severity]");
        await pwExpect(suggestion).toContainText("AI suggests severity Critical");
        await suggestion.getByRole("button", { name: "Accept" }).click();
        expect(decisions).toEqual([{ action: "ACCEPT_RECOMMENDATION", recommendationId: "rec-sev" }]);
        await pwExpect(page.getByRole("heading", { level: 2, name: "Critical severity, category Functional" })).toBeVisible();
        await pwExpect(suggestion).toHaveCount(0);
        await openValues(page);
        const col = page.locator("[data-column=Severity]");
        await pwExpect(col.locator(".bug-value")).toHaveText("Critical");
        await pwExpect(col.getByText("Accepted")).toBeVisible();
        await pwExpect(page.locator(".bug-head").getByText("In review")).toBeVisible();
        await page.context().close();
    });

    it("offers Accept and Reject only where the AI's value differs from the bug's; agreement is shown without buttons", async () => {
        const base = bug();
        const recs = [
            ...base.recommendations.map((r) => (r.id === "rec-sev" ? { ...r, value: { severity: "high" }, evidence: [{ type: "bug", id: "bug-1", field: "actual", quote: "Nothing happens" }] } : r)),
            { ...base.recommendations[1]!, id: "rec-cls", kind: "classification" as const, value: { category: "functional" }, rationale: "A broken control." },
            // Decided by the triage rules (no model), not the AI.
            { ...base.recommendations[1]!, id: "rec-pri", kind: "priority" as const, value: { priority: "P1" }, rationale: "Customers are blocked.", model: null, confidence: 70 },
        ];
        const { page } = await open(bug({ recommendations: recs }));
        // Why, in the closed page; the rest of the reasons are under each value.
        await pwExpect(page.locator(".bug-page > section").first()).toContainText("Customers cannot pay.");
        await openValues(page);
        for (const [column, words] of [["Severity", "AI agrees: High"], ["Category", "AI agrees: Functional"]] as const) {
            const col = page.locator(`[data-column=${column}]`);
            await pwExpect(col.locator(".ai-note")).toContainText(words);
            await pwExpect(col.getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveCount(0);
        }
        const sev = page.locator("[data-column=Severity]");
        await pwExpect(sev.getByText("Customers cannot pay.")).toBeVisible();
        await pwExpect(sev.getByText("Evidence (1)")).toBeVisible();
        // Priority is not set yet: the AI's P1 is a change, so it can be accepted or rejected.
        const pri = page.locator("[data-suggestion=Priority]");
        await pwExpect(pri.locator(".ai-note")).toContainText("The triage rules suggest priority P1");
        await pwExpect(pri.getByText("Suggested by the triage rules, 70% confident")).toBeVisible();
        await pwExpect(sev.getByText("Suggested by AI, 90% confident")).toBeVisible();
        await pwExpect(pri.getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveText(["Accept", "Reject"]);
        // A text suggestion has nothing to agree with: it keeps its buttons.
        await openFold(page, /^Summary/);
        await pwExpect(page.locator(".ai-note[data-rec=summary]").getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveText(["Accept", "Reject"]);
        await page.context().close();
    });

    it("a value the run wrote says it was set by the AI or the rules, not that they agree; one a person set to the same value says agrees; no buttons", async () => {
        const base = bug();
        const pri = (model: string | null) => ({ ...base.recommendations[1]!, id: "rec-pri", kind: "priority" as const, value: { priority: "P1" }, rationale: "Customers are blocked.", model, confidence: 80 });
        const cases = [
            ["triage-model", true, "Set by the AI: P1"],
            [null, true, "Set by the triage rules: P1"],
            ["triage-model", false, "AI agrees: P1"],
        ] as const;
        for (const [model, runSet, words] of cases) {
            const { page } = await open(bug({ priority: "P1", runSet: { ...base.runSet, priority: runSet }, recommendations: [...base.recommendations, pri(model)] }));
            await openValues(page);
            const note = page.locator("[data-column=Priority] .ai-note");
            await pwExpect(note).toContainText(words);
            // Where the lead says who set it, the line under it gives only the confidence.
            await pwExpect(note.locator(".row .t-meta")).toHaveText(runSet ? "80% confident" : "Suggested by AI, 80% confident");
            await pwExpect(note.getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveCount(0);
            await page.context().close();
        }
    });

    it("changing the priority and assigning the suggested person send SET_PRIORITY and ASSIGN", async () => {
        const { page, decisions } = await open(bug());
        await openValues(page);
        await page.getByLabel("Change priority").selectOption("P1");
        await page.locator("[data-column=Priority]").getByRole("button", { name: "Change" }).click();
        await page.getByRole("button", { name: "Assign suggested" }).click();
        expect(decisions).toEqual([
            { action: "SET_PRIORITY", value: "P1" },
            { action: "ASSIGN", assigneeId: DEV.id },
        ]);
        await page.context().close();
    });

    it("an arrow key on Change severity records nothing and keeps the focus there; Change sends the chosen value (audit web-ui-5)", async () => {
        const { page, decisions } = await open(bug());
        const col = page.locator("[data-column=Severity]");
        await openValues(page);
        const select = col.getByLabel("Change severity");
        await select.focus();
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(300);
        expect(decisions).toEqual([]);
        await pwExpect(select).toBeFocused();
        await select.selectOption("low");
        await col.getByRole("button", { name: "Change" }).click();
        expect(decisions).toEqual([{ action: "SET_SEVERITY", value: "low" }]);
        await page.context().close();
    });

    it("on a 390 px phone, a refusal of a control high up the page is brought into view (audit web-ui-6)", async () => {
        const { page, decisions } = await open(bug(), (d) => (d.action === "REJECT_MATCH" ? "This match was already decided by someone else." : bug()), { width: 390, height: 844 });
        const duplicates = fold(page, /^Possible duplicates/);
        await duplicates.getByRole("button", { name: "Reject" }).click();
        expect(decisions).toEqual([{ action: "REJECT_MATCH", matchId: "m-1" }]);
        await pwExpect(bar(page).getByRole("alert")).toHaveText("This match was already decided by someone else.");
        await pwExpect(bar(page).getByRole("alert")).toBeInViewport();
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
        await openFold(page, /^Jira/);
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
        await openFold(page, /^Jira/);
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
        await openFold(page, /^Jira/);
        await page.getByRole("button", { name: "Create Jira issue" }).click();
        await pwExpect(fold(page, /^Jira/).getByRole("alert")).toHaveText("Connect Jira in Integrations first.");
        await pwExpect(bar(page).getByRole("alert")).toHaveCount(0);
        await page.context().close();
    });

    it("keeps the dashboard's query on the back link", async () => {
        const { page } = await open(bug());
        await pwExpect(page.getByRole("link", { name: "Back to bug triage" })).toHaveAttribute("href", `#/projects/${projectId}/triage?tab=critical`);
        await page.context().close();
    });

    it("is axe-clean in light and dark", async () => {
        const { page } = await open(bug({ decisions: [{ id: "d1", action: "SET_SEVERITY", fromValue: "medium", toValue: "high", note: null, actor: DEV, createdAt: "2026-12-01T11:00:00.000Z" }] }));
        // Everything unfolded, so the checker reads all of it.
        await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
        for (const scheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme: scheme });
            await page.waitForTimeout(400);
            const r = await new AxeBuilder({ page }).analyze();
            expect(r.violations.map((v) => `${scheme}: ${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);
        }
        await page.context().close();
    });

    it("fits a 390 px phone with everything unfolded", async () => {
        const { page } = await open(bug(), undefined, { width: 390, height: 844 });
        await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        await page.context().close();
    });

    const decision = (id: string, action: Decision["action"], fromValue: string | null, toValue: string | null, minute = 0): Decision => ({ id, action, fromValue, toValue, note: null, actor: DEV, createdAt: `2026-12-01T11:${String(59 - minute).padStart(2, "0")}:00.000Z` });
    const logLines = (page: Page) => page.locator(".bug-log > li > span:first-child");

    it("decision history says which AI suggestion was accepted or rejected, with its value where it is short", async () => {
        const { page } = await open(
            bug({
                decisions: [
                    decision("d1", "ACCEPT_RECOMMENDATION", "severity", "high"),
                    decision("d2", "ACCEPT_RECOMMENDATION", "classification", "ui"),
                    decision("d3", "ACCEPT_RECOMMENDATION", "root_cause", "The click handler is not bound."),
                    decision("d4", "REJECT_RECOMMENDATION", "priority", "P1"),
                    decision("d5", "ACCEPT_RECOMMENDATION", "assignee", DEV.id),
                ],
            }),
        );
        // The closed part says the newest one.
        await pwExpect(fold(page, /^History/).locator("summary")).toContainText("Last: Accepted the AI's severity: High, Dana Dev");
        await pwExpect(logLines(page)).toHaveText(["Accepted the AI's severity: High.", "Accepted the AI's category: UI.", "Accepted the AI's root cause.", "Rejected the AI's priority: P1.", "Accepted the AI's assignee: Dana Dev."]);
        await page.context().close();

        // Older decisions: a reject kept no value, and the oldest kept neither kind nor value.
        const old = await open(bug({ decisions: [decision("o1", "REJECT_RECOMMENDATION", "priority", null), decision("o2", "ACCEPT_RECOMMENDATION", null, null)] }));
        await pwExpect(logLines(old.page)).toHaveText(["Rejected the AI's priority.", "Accepted an AI suggestion."]);
        await old.page.context().close();
    });

    it("lists missing information without Accept, Reject or suggestion wording", async () => {
        const missing: Rec = { id: "rec-mi", kind: "missing_info", value: { items: ["Browser version"] }, rationale: "The report does not say which browser.", evidence: [], confidence: 70, state: "proposed", model: "m", promptVersion: "1", createdAt: "2026-12-01T10:01:00.000Z" };
        const { page } = await open(bug({ recommendations: [missing] }));
        const section = fold(page, /^Missing information \(1\)/);
        await openFold(page, /^Missing information/);
        await pwExpect(section.getByRole("listitem").filter({ hasText: "Browser version" })).toBeVisible();
        await pwExpect(section.getByRole("button", { name: /Accept|Reject/ })).toHaveCount(0);
        await pwExpect(section.getByText(/Suggested|confident/)).toHaveCount(0);
        await page.context().close();
    });

    it("pages duplicate matches 3 at a time, in the order the server gave", async () => {
        const matches = Array.from({ length: 7 }, (_, i) => ({ ...bug().matches[0]!, id: `m-${i + 1}`, candidate: { id: `bug-c${i + 1}`, ref: `BUG-${i + 11}`, title: `Pay fails ${i + 1}`, status: "new" as const } }));
        const { page } = await open(bug({ matches }));
        const section = fold(page, /^Possible duplicates \(7\)/);
        const shown = () => section.locator("[data-match]").evaluateAll((els) => els.map((e) => e.getAttribute("data-match")));
        await pwExpect(section.getByText("Page 1 of 3")).toBeVisible();
        expect(await shown()).toEqual(["m-1", "m-2", "m-3"]);
        await pwExpect(section.getByRole("button", { name: "Previous" })).toHaveCount(0);
        await section.getByRole("button", { name: "Next" }).click();
        await pwExpect(section.getByText("Page 2 of 3")).toBeVisible();
        expect(await shown()).toEqual(["m-4", "m-5", "m-6"]);
        await section.getByRole("button", { name: "Next" }).click();
        await pwExpect(section.getByText("Page 3 of 3")).toBeVisible();
        expect(await shown()).toEqual(["m-7"]);
        await pwExpect(section.getByRole("button", { name: "Next" })).toHaveCount(0);
        await section.getByRole("button", { name: "Previous" }).click();
        await pwExpect(section.getByText("Page 2 of 3")).toBeVisible();
        expect(await shown()).toEqual(["m-4", "m-5", "m-6"]);
        await page.context().close();

        // Three or fewer: no pager.
        const few = await open(bug());
        await pwExpect(few.page.locator("[data-match]")).toHaveCount(1);
        await pwExpect(few.page.getByText(/Page \d+ of/)).toHaveCount(0);
        await few.page.context().close();
    });

    it("lines up Change category, Change severity and Change priority along the bottom when the columns hold different amounts of text", async () => {
        const base = bug();
        const pri: Rec = { ...base.recommendations[1]!, id: "rec-pri", kind: "priority", value: { priority: "P1", factors: ["Customers are blocked", "No workaround", "Seen on every browser"] }, rationale: "Checkout is the main flow." };
        // The suggestions were decided, so each reason is under its value.
        const { page } = await open(bug({ priority: "P1", recommendations: [...base.recommendations, pri] }));
        await page.evaluate(() => document.fonts.ready);
        await openValues(page);
        // The columns' text really differs: what sits above each control ends at different heights.
        const above = await page.locator(".bug-cell .field").evaluateAll((els) => els.map((e) => e.previousElementSibling!.getBoundingClientRect().bottom));
        expect(above).toHaveLength(3);
        expect(Math.max(...above) - Math.min(...above)).toBeGreaterThan(20);
        const bottoms = await Promise.all(
            ["Change category", "Change severity", "Change priority"].map(async (l) => {
                const b = (await page.getByLabel(l).boundingBox())!;
                return b.y + b.height;
            }),
        );
        expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);
        await page.context().close();
    });

    it("shows the 5 newest decisions and history lines, with Show more and Show less for the rest", async () => {
        const decisions = Array.from({ length: 7 }, (_, i) => decision(`d${i + 1}`, "SET_PRIORITY", null, `P${i % 4}`, i));
        const signals = Array.from({ length: 7 }, (_, i) => ({ kind: "recurred" as const, text: `Signal ${i + 1}.`, refs: [] }));
        const { page } = await open(bug({ decisions, history: { signals } }));
        const history = fold(page, /^History/);
        await openFold(page, /^History/);
        const signalLines = history.locator("ul.bullets > li");
        await pwExpect(logLines(page)).toHaveCount(5);
        await pwExpect(logLines(page).first()).toHaveText("Changed the priority from not set to P0.");
        await pwExpect(signalLines).toHaveText(["Signal 1.", "Signal 2.", "Signal 3.", "Signal 4.", "Signal 5."]);
        // History lines come first on the page, then decision history.
        const more = history.getByRole("button", { name: "Show more" });
        await pwExpect(more).toHaveCount(2);
        await more.last().click();
        await pwExpect(logLines(page)).toHaveCount(7);
        await pwExpect(signalLines).toHaveCount(5);
        await history.getByRole("button", { name: "Show less" }).click();
        await pwExpect(logLines(page)).toHaveCount(5);
        await history.getByRole("button", { name: "Show more" }).first().click();
        await pwExpect(signalLines).toHaveCount(7);
        await page.context().close();

        // Five or fewer: nothing to fold.
        const few = await open(bug({ decisions: decisions.slice(0, 5), history: { signals: signals.slice(0, 5) } }));
        await pwExpect(logLines(few.page)).toHaveCount(5);
        await pwExpect(few.page.getByRole("button", { name: /Show (more|less)/ })).toHaveCount(0);
        await few.page.context().close();
    });
});
