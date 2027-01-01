/**
 * A Bug Triage project's dashboard in a real browser (port 9721). The platform is real; the project reads as a triage project and the
 * triage routes are scripted with page.route (the contract's shapes), so this checks the page, not the server: what to do next comes
 * from the summary; the tabs, filters and pages live in the address and reach the list request; rows link to the bug with that query;
 * the import modal's column mapping; manual add; quick actions follow `can` and the sources; the empty state; only the Bug Triage
 * and Settings tabs; triage Settings, its Azure DevOps panel (scripted too); axe; 390 px with no sideways scroll. Requires `web/dist` (vite build).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";

const PORT = 9721;
const BASE = `http://127.0.0.1:${PORT}`;
let browser: Browser;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let dataDir = "";
let page: Page;
let pid = "";

const ALL_ON = { description: true, category: true, duplicates: true, severity: true, priority: true, assignment: true, rootCause: true, approval: true, closure: true };
const baseSummary = () => ({
    tiles: { total: 30, critical: 4, high: 6, medium: 9, low: 5, duplicates: 3, awaitingApproval: 7 },
    insights: { fixNow: 4, duplicates: 3, invalid: 2, deferred: 5, awaiting: 7 },
    tabs: { all: 30, triaged: 20, needsReview: 7, duplicates: 3, critical: 4, defer: 5 },
    newOrChanged: 12,
    openBugs: 28,
    lastAnalysisAt: null as string | null,
    run: null,
    settings: { sources: ["import", "manual"], options: { ...ALL_ON } },
    can: { write: true, approve: true, run: true, export: true },
});
let summary = baseSummary();
let summaryReads = 0;
let bugRequests: URL[] = [];
let posts: Record<string, Array<Record<string, unknown>>> = {};

const row = (n: number) => ({
    id: `bug-${n}`,
    ref: `BUG-${n}`,
    number: n,
    externalRef: null,
    source: "import",
    title: `Checkout fails ${n}`,
    category: "functional",
    severity: n === 1 ? "critical" : "medium",
    priority: n === 1 ? "P0" : "P2",
    status: "new",
    assignee: n === 1 ? { id: "u1", name: "Asha Rao" } : null,
    aiConfidence: n === 1 ? 82 : null,
    duplicateOf: n === 2 ? { id: "bug-1", ref: "BUG-1" } : null,
    changed: false,
    analysed: n === 1,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T10:00:00Z",
});
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function script() {
    await page.route(`**/api/projects/${pid}`, async (route) => {
        if (route.request().method() === "PATCH") {
            (posts.patch ??= []).push(route.request().postDataJSON());
            return json(route, { ok: true });
        }
        const real = await (await route.fetch()).json();
        await json(route, { ...real, projectType: "triage", triageSettings: summary.settings });
    });
    await page.route(`**/api/projects/${pid}/triage/**`, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const tail = url.pathname.split("/triage/")[1];
        if (tail === "summary") {
            summaryReads++;
            return json(route, summary);
        }
        if (tail === "bugs" && req.method() === "GET") {
            bugRequests.push(url);
            const total = summary.tabs.all;
            const offset = Number(url.searchParams.get("offset") ?? 0);
            const items = Array.from({ length: Math.max(0, Math.min(25, total - offset)) }, (_, i) => row(offset + i + 1));
            return json(route, { items, total });
        }
        if (tail === "bugs" && req.method() === "POST") {
            (posts.bug ??= []).push(req.postDataJSON());
            return json(route, { ...row(31), title: req.postDataJSON().title }, 201);
        }
        if (tail === "runs/latest") return json(route, { run: null });
        if (tail === "import/preview") {
            (posts.preview ??= []).push(req.postDataJSON());
            return json(route, {
                headers: ["Key", "Summary", "Details", "Sev"],
                mapping: { externalRef: 0, title: 1, description: null, steps: null, expected: null, actual: null, environment: null, area: null, reporter: null, severity: 3, priority: null, category: null },
                sample: [{ externalRef: "SUP-1", title: "Login button does nothing", severity: "High" }],
                total: 4,
                problems: ["Row 4 has no title and will be skipped."],
            });
        }
        if (tail === "import") {
            (posts.import ??= []).push(req.postDataJSON());
            return json(route, { added: 3, updated: 1, skipped: 0, problems: [] });
        }
        return json(route, { error: "Not scripted." }, 404);
    });
}

const visit = async (hash: string) => {
    await page.goto("about:blank");
    await page.goto(`${BASE}/${hash}`);
    await pwExpect(page.getByRole("heading", { name: "Bug Triage Dashboard" })).toBeVisible();
};
const hash = () => page.evaluate(() => decodeURIComponent(location.hash));
const lastBugs = () => bugRequests[bugRequests.length - 1]!.searchParams;
const quick = () => page.getByTestId("quick-actions");

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the web UI first");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-dash-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "triage-dash-ui-secret-key-0123456" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    pid = String((platform.repo.createProject({ name: "Support bugs" }) as { id: string }).id);
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await script();
}, 60_000);
afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
    summary = baseSummary();
    bugRequests = [];
    posts = {};
});

describe("Bug Triage dashboard", () => {
    it("says what to do next with each count once, each opening its list, and only the Bug Triage and Settings tabs", async () => {
        await visit(`#/projects/${pid}`);
        const next = page.getByTestId("next-steps");
        const to = (q: string) => `#/projects/${pid}/triage?${q}`;
        for (const [name, href] of [
            ["4 bugs to fix now", to("tab=critical")],
            ["7 bugs waiting for your approval", to("tab=needsReview")],
            ["3 possible duplicates to decide", to("tab=duplicates")],
            ["6 high priority (P1)", to("tab=high")],
            ["9 medium priority (P2)", to("tab=medium")],
            ["5 can wait for the next release (P3)", to("tab=defer")],
            ["2 not a bug or waiting for information", to("status=not_a_bug%2Cneeds_info")],
        ] as const)
            await pwExpect(next.getByRole("link", { name, exact: true })).toHaveAttribute("href", href);
        await pwExpect(next.getByRole("link")).toHaveCount(7);
        await pwExpect(page.getByTestId("last-analysis")).toHaveText("No analysis yet");
        const tabs = page.getByRole("navigation", { name: "Project sections" }).getByRole("link");
        await pwExpect(tabs).toHaveText(["Bug Triage", "Settings"]);
    });

    it("a link that carries a count drops the search and filters that are on, so the list holds what it counts", async () => {
        await visit(`#/projects/${pid}/triage?severity=low&q=login`);
        await pwExpect(page.getByText("Filters (1 on)")).toBeVisible();
        await page.getByTestId("next-steps").getByRole("link", { name: "4 bugs to fix now" }).click();
        await pwExpect.poll(hash).toBe(`#/projects/${pid}/triage?tab=critical`);
        await pwExpect(page.getByLabel("Search bugs")).toHaveValue("");
    });

    it("a next step opens its list and scrolls to it, again when it is the list already open; on a phone the open tab is in view", async () => {
        await visit(`#/projects/${pid}`);
        await pwExpect(page.getByTestId("bug-table")).toBeVisible();
        const listTop = () => page.evaluate(() => document.getElementById("tri-bugs")!.getBoundingClientRect().top);
        const shown = async () => {
            await pwExpect.poll(listTop).toBeLessThan(40);
            expect(await listTop()).toBeGreaterThanOrEqual(0);
            await pwExpect(page.locator("#tri-bugs")).toBeFocused();
        };
        const critical = page.getByTestId("next-steps").getByRole("link", { name: /to fix now/ });
        expect(await listTop()).toBeGreaterThan(40);
        await critical.click();
        await pwExpect(page.getByRole("navigation", { name: "Bug lists" }).getByRole("link", { name: "To fix now" })).toHaveAttribute("aria-current", "page");
        await shown();
        await page.evaluate(() => scrollTo(0, 0));
        await pwExpect.poll(listTop).toBeGreaterThan(40);
        await critical.click();
        await shown();
        await page.evaluate(() => scrollTo(0, 0));
        await page.getByTestId("next-steps").getByRole("link", { name: /waiting for your approval/ }).click();
        expect(await hash()).toContain("tab=needsReview");
        await shown();
        await page.setViewportSize({ width: 390, height: 844 });
        try {
            await visit(`#/projects/${pid}/triage?tab=defer`);
            const fits = () =>
                page.evaluate(() => {
                    const nav = document.querySelector<HTMLElement>(".tri-tabs")!;
                    const t = nav.querySelector('[aria-current="page"]')!.getBoundingClientRect();
                    const n = nav.getBoundingClientRect();
                    return t.left >= n.left && t.right <= n.right;
                });
            await pwExpect.poll(fits).toBe(true);
        } finally {
            await page.setViewportSize({ width: 1280, height: 900 });
        }
    });

    it("keeps the tab, filters, search and page in the address and sends them with the list request; rows link with that query", async () => {
        await visit(`#/projects/${pid}`);
        await pwExpect(page.getByTestId("bug-table").locator("tbody tr")).toHaveCount(25);
        expect(lastBugs().get("tab")).toBe("all");
        expect(lastBugs().get("view")).toBe("filed");
        expect(lastBugs().get("limit")).toBe("25");
        expect(lastBugs().get("offset")).toBe("0");

        await page.getByTestId("next-steps").getByRole("link", { name: /waiting for your approval/ }).click();
        await pwExpect.poll(hash).toBe(`#/projects/${pid}/triage?tab=needsReview`);
        await pwExpect.poll(() => lastBugs().get("tab")).toBe("needsReview");
        expect(lastBugs().get("view")).toBeNull();

        await page.getByText("Filters", { exact: true }).click();
        await page.getByLabel("Severity").selectOption("critical");
        await pwExpect.poll(hash).toContain("severity=critical");
        await pwExpect(page.getByText("Filters (1 on)")).toBeVisible();
        await pwExpect.poll(() => lastBugs().get("severity")).toBe("critical");
        expect(lastBugs().get("tab")).toBe("needsReview");

        await page.getByLabel("Search bugs").fill("login");
        await pwExpect.poll(hash).toContain("q=login");
        await pwExpect.poll(() => lastBugs().get("q")).toBe("login");

        // Rows link to the bug with the dashboard's query, so the bug page can go back to the same list.
        const link = page.getByTestId("bug-table").getByRole("link", { name: "Checkout fails 1", exact: true });
        const href = decodeURIComponent((await link.getAttribute("href"))!);
        expect(href.startsWith(`#/projects/${pid}/triage/bug-1?`)).toBe(true);
        expect(href).toContain("tab=needsReview");
        expect(href).toContain("severity=critical");
        expect(href).toContain("q=login");

        // Opening the dashboard's address with a query (Refresh, the bug page's back link) keeps the filters.
        await visit(`#/projects/${pid}/triage?tab=critical&priority=P0`);
        await pwExpect(page.getByRole("navigation", { name: "Bug lists" }).getByRole("link", { name: "To fix now" })).toHaveAttribute("aria-current", "page");
        await pwExpect(page.getByLabel("Priority")).toBeVisible();
        await pwExpect(page.getByLabel("Priority")).toHaveValue("P0");
        await pwExpect.poll(() => lastBugs().get("tab")).toBe("critical");
        expect(lastBugs().get("priority")).toBe("P0");
    });

    it("lists Bugs (as filed) and Triaged bugs (analysed, current values) first, each with its count and a line saying which values it shows", async () => {
        await visit(`#/projects/${pid}`);
        const lists = page.getByRole("navigation", { name: "Bug lists" }).getByRole("link");
        await pwExpect(lists).toHaveText(["Bugs30", "Triaged bugs20"]);
        await pwExpect(lists.first()).toHaveAttribute("aria-current", "page");
        await pwExpect(page.getByTestId("tab-note")).toHaveText("Every bug as it was filed. What the AI set is under Triaged bugs.");
        await pwExpect(page.getByTestId("bug-table").locator("thead th")).toHaveText(["Bug ID", "Title", "Category", "Severity", "Priority", "Assigned to", "Status"]);
        await lists.nth(1).click();
        await pwExpect.poll(hash).toBe(`#/projects/${pid}/triage?tab=triaged`);
        await pwExpect.poll(() => lastBugs().get("view")).toBe("triaged");
        expect(lastBugs().get("tab")).toBe("all");
        await pwExpect(page.getByTestId("tab-note")).toHaveText("The bugs the AI has analysed, with their current category, severity and priority.");
        // The filters go to the same view.
        await page.getByText("Filters", { exact: true }).click();
        await page.getByLabel("Severity").selectOption("high");
        await pwExpect.poll(() => lastBugs().get("severity")).toBe("high");
        expect(lastBugs().get("view")).toBe("triaged");
    });

    it("pages by 25", async () => {
        await visit(`#/projects/${pid}`);
        await pwExpect(page.getByText("Showing 1–25 of 30 bugs")).toBeVisible();
        await page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name: "Next" }).click();
        await pwExpect.poll(hash).toBe(`#/projects/${pid}/triage?page=2`);
        await pwExpect.poll(() => lastBugs().get("offset")).toBe("25");
        await pwExpect(page.getByText("Showing 26–30 of 30 bugs")).toBeVisible();
        await pwExpect(page.getByTestId("bug-table").locator("tbody tr")).toHaveCount(5);
        // A new filter starts again at page 1.
        // Nobody on this page is assigned, so the column is not shown.
        await pwExpect(page.getByTestId("bug-table").locator("thead th")).toHaveText(["Bug ID", "Title", "Category", "Severity", "Priority", "Status"]);
        await page.getByText("Filters", { exact: true }).click();
        await page.getByLabel("Category").selectOption("ui");
        await pwExpect.poll(hash).toBe(`#/projects/${pid}/triage?category=ui`);
        await pwExpect.poll(() => lastBugs().get("offset")).toBe("0");

        // A page past the end (its last bug just left the list, or an old link) points back to the last page.
        await visit(`#/projects/${pid}/triage?page=3`);
        await page.getByRole("link", { name: "Go to the last page" }).click();
        await pwExpect.poll(hash).toBe(`#/projects/${pid}/triage?page=2`);
        await pwExpect(page.getByTestId("bug-table").locator("tbody tr")).toHaveCount(5);
    });

    it("a filter picked while the search is still waiting is kept", async () => {
        await visit(`#/projects/${pid}/triage`);
        await pwExpect(page.getByTestId("bug-table").locator("tbody tr")).toHaveCount(25);
        await page.getByText("Filters", { exact: true }).click();
        await page.getByLabel("Search bugs").fill("login");
        await page.getByLabel("Severity").selectOption("critical");
        await pwExpect.poll(hash).toContain("q=login");
        expect(await hash()).toContain("severity=critical");
    });

    it("imports a file: preview, change a column, import, and the result line", async () => {
        await visit(`#/projects/${pid}`);
        const reads = summaryReads;
        await quick().getByRole("button", { name: "Import bugs (CSV / XLSX)" }).click();
        const dialog = page.getByTestId("import-bugs");
        await dialog.locator("#import-bugs-file").setInputFiles({ name: "bugs.csv", mimeType: "text/csv", buffer: Buffer.from("Key,Summary,Details,Sev\nSUP-1,Login button does nothing,Click it,High\n") });
        await pwExpect(dialog.getByTestId("import-mapping")).toBeVisible();
        expect(posts.preview![0]).toMatchObject({ filename: "bugs.csv" });
        expect(Buffer.from(String(posts.preview![0]!.contentBase64), "base64").toString()).toContain("SUP-1,Login button does nothing");
        await pwExpect(dialog.getByLabel("Title (needed)")).toHaveValue("1");
        await pwExpect(dialog.getByTestId("import-sample")).toContainText("Login button does nothing");
        await pwExpect(dialog).toContainText("Row 4 has no title and will be skipped.");
        await dialog.getByLabel("Description").selectOption({ label: "Details" });
        await dialog.getByLabel("Severity").selectOption("");
        await dialog.getByRole("button", { name: "Import", exact: true }).click();
        await pwExpect(dialog.getByTestId("import-result")).toHaveText("3 added, 1 updated, 0 skipped.");
        const sent = posts.import![0]!;
        expect(sent).toMatchObject({ filename: "bugs.csv", mapping: { externalRef: 0, title: 1, description: 2, severity: null } });
        expect(sent.contentBase64).toBe(posts.preview![0]!.contentBase64);
        await pwExpect.poll(() => summaryReads).toBeGreaterThan(reads);
        await dialog.getByRole("button", { name: "Done" }).click();
        await pwExpect(dialog).toHaveCount(0);
    });

    it("adds a bug by hand: the title is needed, empty fields are not sent", async () => {
        await visit(`#/projects/${pid}`);
        await quick().getByRole("button", { name: "Add bug" }).click();
        const form = page.getByTestId("bug-form");
        await form.getByRole("button", { name: "Add bug" }).click();
        await pwExpect(form.getByText("Give the bug a title.")).toBeVisible();
        expect(posts.bug).toBeUndefined();
        await form.getByLabel("Title").fill("  Search shows old prices ");
        await form.getByLabel("Steps to reproduce").fill("Search for a shoe");
        await form.getByLabel("Priority (optional)").selectOption("P1");
        await form.getByRole("button", { name: "Add bug" }).click();
        await pwExpect(form).toHaveCount(0);
        expect(posts.bug).toEqual([{ title: "Search shows old prices", steps: "Search for a shoe", priority: "P1" }]);
    });

    it("Escape asks before it throws away a typed bug; an empty form closes at once (r4-walk-3, owner decision 36)", async () => {
        await visit(`#/projects/${pid}`);
        const form = page.getByTestId("bug-form");
        const ask = page.getByRole("dialog", { name: "Discard what you typed?" });
        await quick().getByRole("button", { name: "Add bug" }).click();
        await pwExpect(form).toBeVisible();
        await page.keyboard.press("Escape");
        await pwExpect(form).toHaveCount(0);
        await pwExpect(ask).toHaveCount(0);
        await quick().getByRole("button", { name: "Add bug" }).click();
        await form.getByLabel("Title").fill("Cart forgets items");
        await form.getByLabel("Steps to reproduce").fill("Add a shoe, reload the page");
        await page.keyboard.press("Escape");
        await pwExpect(ask).toBeVisible();
        await pwExpect(ask.getByRole("button", { name: "Keep editing" })).toBeFocused();
        expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);
        await ask.getByRole("button", { name: "Keep editing" }).click();
        await pwExpect(ask).toHaveCount(0);
        await pwExpect(form.getByLabel("Title")).toHaveValue("Cart forgets items");
        await pwExpect(form.getByLabel("Steps to reproduce")).toBeFocused();
        await page.keyboard.press("Escape");
        await ask.getByRole("button", { name: "Discard" }).click();
        await pwExpect(form).toHaveCount(0);
        await pwExpect(ask).toHaveCount(0);
        expect(posts.bug).toBeUndefined();
        await quick().getByRole("button", { name: "Add bug" }).click();
        await pwExpect(form.getByLabel("Title")).toHaveValue("");
    });

    it("hides or switches off quick actions by permission and source, with a reason", async () => {
        summary.settings = { sources: ["import"], options: { ...ALL_ON } };
        summary.can = { write: false, approve: false, run: true, export: false };
        await visit(`#/projects/${pid}`);
        await pwExpect(quick().getByRole("button", { name: "Add bug" })).toHaveCount(0);
        const imp = quick().getByRole("button", { name: "Import bugs (CSV / XLSX)" });
        await pwExpect(imp).toHaveAttribute("aria-disabled", "true");
        await imp.hover();
        await pwExpect(page.getByText("You may not add bugs in this project.")).toBeVisible();
        await quick().getByRole("button", { name: "More" }).click();
        await pwExpect(quick().getByRole("menuitem")).toHaveText([/Re-analyse all bugs/]);
        await pwExpect(page.getByTestId("next-steps").getByRole("link", { name: "7 bugs waiting for approval" })).toBeVisible();

        // Who may export finds the report there; the bugs nobody has are a filter.
        summary = baseSummary();
        await visit(`#/projects/${pid}`);
        await quick().getByRole("button", { name: "More" }).click();
        await pwExpect(quick().getByRole("menuitem", { name: "Generate triage report" })).toBeVisible();
        await page.keyboard.press("Escape");
        await page.getByText("Filters", { exact: true }).click();
        await page.getByLabel("Assigned to").selectOption({ label: "Nobody" });
        await pwExpect.poll(() => lastBugs().get("assignee")).toBe("none");
    });

    it("with no bugs, offers the two ways to bring them in", async () => {
        summary.tabs = { all: 0, triaged: 0, needsReview: 0, duplicates: 0, critical: 0, defer: 0 };
        await visit(`#/projects/${pid}`);
        const empty = page.locator(".empty", { hasText: "No bugs yet" });
        await pwExpect(empty.getByRole("button", { name: "Import bugs (CSV / XLSX)" })).toBeVisible();
        await pwExpect(empty.getByRole("button", { name: "Add bug" })).toBeVisible();
        await pwExpect(page.getByTestId("bug-table")).toHaveCount(0);
    });

    it("has a Bug Triage section in Settings that saves the sources and options; no testing-only sections", async () => {
        await page.goto("about:blank");
        await page.goto(`${BASE}/#/projects/${pid}/settings`);
        const section = page.getByTestId("triage-settings");
        await pwExpect(section).toBeVisible();
        await pwExpect(page.getByRole("navigation", { name: "Settings sections" }).getByRole("link")).toHaveText(["General", "Members", "Connections"]);
        await pwExpect(page.getByRole("group", { name: "Testing mode" })).toHaveCount(0);
        await section.getByRole("checkbox", { name: "Bug closure (human verification)" }).uncheck();
        await section.getByRole("button", { name: "Save changes" }).click();
        await pwExpect.poll(() => posts.patch?.length ?? 0).toBe(1);
        expect(posts.patch![0]).toEqual({ triageSettings: { sources: ["import", "manual"], options: { ...ALL_ON, closure: false } } });
    });

    it("the Azure DevOps panel: warns when the process has no Bug type, turns on the AI setting Severity and Priority, and says Updated", async () => {
        let conn = { id: "c1", orgUrl: "https://dev.azure.com/acme", adoProject: "Shop", statusField: null as string | null, aiSetsFields: false, bugTypeMissing: true, createdAt: "2026-12-01T10:00:00Z", createdBy: null, webhookUrl: "/api/hooks/azure-devops/c1" };
        const changes: unknown[] = [];
        const ado = `**/api/projects/${pid}/azure-devops**`;
        await page.route(ado, async (route) => {
            const req = route.request();
            const tail = new URL(req.url()).pathname.split("/azure-devops")[1];
            if (tail === "" && req.method() === "GET") return json(route, { connections: [conn] });
            if (tail === "/c1/items") return json(route, { items: [] });
            if (tail === "/c1" && req.method() === "PATCH") {
                changes.push(req.postDataJSON());
                conn = { ...conn, ...req.postDataJSON() };
                return json(route, { connection: conn });
            }
            if (tail === "/c1/setup") {
                conn = { ...conn, statusField: "Custom.AITriageStatus", bugTypeMissing: false };
                return json(route, { statusField: conn.statusField, bugTypeMissing: false, queries: [{ name: "Bugs", result: "existed" }, { name: "Triaged Bugs", result: "updated" }], manualSteps: [], connection: conn });
            }
            return json(route, { error: "Not scripted." }, 404);
        });
        try {
            await page.goto("about:blank");
            await page.goto(`${BASE}/#/projects/${pid}/settings`);
            const panel = page.getByTestId("ado-panel");
            const row = panel.getByTestId("ado-connection");
            await pwExpect(row.getByText("Nothing in this project can be triaged")).toBeVisible();
            const r = await new AxeBuilder({ page }).include('[data-testid="ado-panel"]').analyze();
            expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);

            const box = row.getByRole("checkbox", { name: "Let the AI set Severity and Priority" });
            await pwExpect(box).not.toBeChecked();
            await box.check();
            await pwExpect.poll(() => changes).toEqual([{ aiSetsFields: true }]);
            await pwExpect(box).toBeChecked();

            await row.getByRole("button", { name: "Set up field and queries" }).click();
            await pwExpect(row.getByTestId("ado-setup-result")).toContainText("Triaged Bugs: Updated");
            await pwExpect(row.getByText("Nothing in this project can be triaged")).toHaveCount(0);
        } finally {
            await page.unroute(ado);
        }
    });

    it("passes axe and fits 390 px with no sideways page scroll", async () => {
        await visit(`#/projects/${pid}`);
        await pwExpect(page.getByTestId("bug-table")).toBeVisible();
        const r = await new AxeBuilder({ page }).analyze();
        expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);
        await page.setViewportSize({ width: 390, height: 844 });
        try {
            await page.waitForTimeout(300);
            expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
            // A bug's severity and status are on the screen without scrolling the table.
            const severity = (await page.getByTestId("bug-table").locator("tbody tr").first().getByText("Critical").boundingBox())!;
            expect(severity.x + severity.width).toBeLessThanOrEqual(390);
            expect(await page.locator(".tri-scroll").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
            const list = await page.getByTestId("bug-table").boundingBox();
            const side = await page.getByTestId("quick-actions").boundingBox();
            expect(side!.y).toBeLessThan(list!.y);
        } finally {
            await page.setViewportSize({ width: 1280, height: 900 });
        }
    });
});

describe("Bug Triage dashboard against the real triage routes", () => {
    it("a project made as Bug Triage: add a bug, import a CSV, and the list and tiles show them", async () => {
        const made = await fetch(`${BASE}/api/projects`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-requested-with": "ai-studio" },
            body: JSON.stringify({ name: "Real triage", projectType: "triage", triageSettings: { sources: ["import", "manual"], options: ALL_ON } }),
        });
        expect(made.status).toBeLessThan(300);
        const id = String((await made.json()).id);
        await visit(`#/projects/${id}`);
        await pwExpect(page.locator(".empty", { hasText: "No bugs yet" })).toBeVisible();

        await page.locator(".empty").getByRole("button", { name: "Add bug" }).click();
        const form = page.getByTestId("bug-form");
        await form.getByLabel("Title").fill("Cart total ignores the coupon");
        await form.getByRole("button", { name: "Add bug" }).click();
        await pwExpect(form).toHaveCount(0);
        await pwExpect(page.getByTestId("bug-table").getByRole("link", { name: "Cart total ignores the coupon" })).toBeVisible();

        await quick().getByRole("button", { name: "Import bugs (CSV / XLSX)" }).click();
        const dialog = page.getByTestId("import-bugs");
        await dialog.locator("#import-bugs-file").setInputFiles({ name: "bugs.csv", mimeType: "text/csv", buffer: Buffer.from("ID,Title,Description\nSUP-1,Login button does nothing,Click it\nSUP-2,Search is slow,Takes 9 s\n") });
        await pwExpect(dialog.getByLabel("Title (needed)")).toHaveValue("1");
        await dialog.getByRole("button", { name: "Import", exact: true }).click();
        await pwExpect(dialog.getByTestId("import-result")).toHaveText("2 added, 0 updated, 0 skipped.");
        await dialog.getByRole("button", { name: "Done" }).click();
        await pwExpect(page.getByTestId("bug-table").locator("tbody tr")).toHaveCount(3);
        await pwExpect(page.getByRole("navigation", { name: "Bug lists" }).getByRole("link")).toHaveText(["Bugs3"]);

        // The AI analysed one bug and filled its empty severity: Bugs still shows it as filed, Triaged bugs shows only it, with the AI's value.
        platform.db.run("UPDATE triage_bugs SET analysed_hash = content_hash, status = 'ai_analysed', severity = 'high' WHERE project_id = ? AND title = 'Search is slow'", id);
        await visit(`#/projects/${id}`);
        const slow = page.getByTestId("bug-table").locator("tbody tr", { hasText: "Search is slow" });
        await pwExpect(page.getByTestId("bug-table").locator("thead th")).toHaveText(["Bug ID", "Title", "Status"]);
        await pwExpect(slow).not.toContainText("High");
        await page.getByRole("navigation", { name: "Bug lists" }).getByRole("link", { name: /Triaged bugs/ }).click();
        await pwExpect(page.getByTestId("bug-table").locator("tbody tr")).toHaveCount(1);
        await pwExpect(slow).toContainText("High");
        await pwExpect(page.getByRole("navigation", { name: "Project sections" }).getByRole("link")).toHaveText(["Bug Triage", "Settings"]);
    });
});
