/**
 * The outcome report of a Test Case Generation project in a real browser (founder 2026-11-19 P3, P7, R8, R15; PLAN.md U3). The
 * components are not wired into a page yet (that is U4 and U5), so this file bundles a test page with esbuild
 * (tests/fixtures/outcome-harness.tsx) and renders fixture outcomes (tests/fixtures/outcome-fixtures.ts):
 *
 * - one sentence, and one page count: its pages equal the tree's nodes; the failed addresses are one row apart from the tree;
 * - each test case is one row under its page, critical first; a search, a page of the tree or "Show them" narrows the one list;
 * - every node's number equals the test cases listed when it is selected, and the numbers add up to the total;
 * - the tree by keyboard (one tab stop, arrows open, close and move, Home and End, Enter selects) and by pointer (expand and collapse);
 * - an open case shows its preconditions, steps and expected result, and who can do it;
 * - the empty, still-running and stopped states, no download button without the export permission, a phone-sized screen;
 * - no accessibility violations (axe), with the colour scheme set to light and to dark.
 *
 * Run: node scripts/with-lock.mjs browser -- npx vitest run tests/platform/reports/outcome-report-ui.test.ts (no web build needed).
 * Screenshots: $OUTCOME_SHOTS (when set).
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../src/config.js";
import { FULL } from "../../fixtures/outcome-fixtures.js";

const SHOTS = process.env.OUTCOME_SHOTS;
let dir: string;
let server: http.Server;
let base: string;
let browser: Browser;
let page: Page;
const consoleErrors: string[] = [];

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Outcome report</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600&family=JetBrains+Mono:wght@500;600&display=swap">
<link rel="stylesheet" href="/outcome-harness.css"></head><body><div id="root"></div><script type="module" src="/outcome-harness.js"></script></body></html>`;

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-outcome-ui-"));
    await build({
        entryPoints: [path.join(REPO_ROOT, "tests/fixtures/outcome-harness.tsx")],
        bundle: true,
        outdir: dir,
        format: "esm",
        jsx: "automatic",
        loader: { ".png": "dataurl", ".svg": "dataurl" },
        define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
        logLevel: "silent",
    });
    fs.writeFileSync(path.join(dir, "index.html"), HTML);
    server = http.createServer((req, res) => {
        const name = new URL(req.url ?? "/", "http://x").pathname;
        const file = name === "/" ? "index.html" : name.slice(1);
        const full = path.join(dir, file);
        if (!/^[\w.-]+$/.test(file) || !fs.existsSync(full)) return res.writeHead(404).end("not found");
        const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
        res.writeHead(200, { "content-type": `${type}; charset=utf-8` }).end(fs.readFileSync(full));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://localhost:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch();
    // AxeBuilder needs a page from a context made by the test.
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on("console", (m) => m.type() === "error" && !/fonts\.(googleapis|gstatic)/.test(m.text()) && consoleErrors.push(m.text()));
    page.on("pageerror", (e) => consoleErrors.push(String(e)));
    if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
}, 60_000);

afterAll(async () => {
    await browser?.close();
    await new Promise((r) => server?.close(r));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** The page, with its page tree unfolded (it is folded until someone wants it). */
async function open(fixture: string, extra = "") {
    await page.goto(`${base}/?fixture=${fixture}${extra}`);
    await page.getByTestId("case-outcome").waitFor();
    const tree = page.locator("summary", { hasText: /^Page tree/ });
    if (await tree.count()) await tree.click();
}
/** One test case's row, its page's row opened first when the list is by page. */
async function caseRow(id: string) {
    const row = page.getByTestId("case-row").filter({ hasText: id });
    const group = page.getByTestId("case-group").filter({ has: row });
    if ((await group.count()) && !(await row.isVisible())) await group.locator("summary").first().click();
    return row;
}
const items = () => page.getByRole("treeitem");
const focusedName = () => page.evaluate(() => document.activeElement?.querySelector(".ot-title")?.textContent ?? null);
async function expandAll() {
    for (let i = 0; i < 50; i++) {
        const closed = page.locator('.ot-item[aria-expanded="false"] > .ot-row .ot-chev');
        if ((await closed.count()) === 0) return;
        await closed.first().click();
    }
}
/** A full-page screenshot with the pointer moved off the page and animations finished. */
async function shot(name: string) {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(SHOTS!, name), fullPage: true, animations: "disabled" });
}
const shown = () => page.getByTestId("case-row");

describe("outcome report", () => {
    it("says one summary line whose page count is the tree's nodes, with the failed addresses once and apart", async () => {
        await open("full");
        await expect.poll(() => page.getByTestId("outcome-summary").textContent()).toBe("11 of the 12 pages have test cases of their own. A tool can run 14; a person does 2 by hand. This agent only writes them: nothing was run.");
        await expect.poll(() => page.locator("h3").first().textContent()).toBe("16 test cases for 12 pages");
        await expandAll();
        expect(await items().count()).toBe(FULL.tree.length);
        expect(await items().count()).toBe(12);
        // Failed addresses: one row, outside the tree, never a node.
        await expect.poll(() => page.getByTestId("outcome-first").textContent()).toContain("5 addresses could not be opened");
        expect(await page.getByRole("tree").getByText(/could not be opened/).count()).toBe(0);
        expect(await page.getByTestId("outcome-not-opened").evaluate((el) => !!el.closest('[role="tree"]'))).toBe(false);
        // What the understanding said, folded, and the one download.
        expect(await page.getByTestId("outcome-missing").locator("li").count()).toBe(2);
        expect(await page.getByTestId("outcome-missing").locator("li").first().isVisible()).toBe(false);
        const dl = page.getByTestId("outcome-download");
        expect(await dl.textContent()).toBe("Download test cases");
        expect(await dl.getAttribute("href")).toBe("/api/projects/p1/outcome/workbook");
        expect(await dl.getAttribute("download")).not.toBeNull();
        expect(await page.getByRole("link").count()).toBe(1);
        // Each case once, under its page; every page is closed.
        expect(await page.getByTestId("case-group").count()).toBe(11);
        expect(await shown().count()).toBe(16);
        expect(await shown().first().isVisible()).toBe(false);
        expect(await page.getByTestId("outcome-without").locator("li").allTextContents()).toEqual(["About us /about"]);
        // No pass or fail, no runs of tests, no second list of pages.
        const text = (await page.getByTestId("case-outcome").textContent()) ?? "";
        for (const banned of ["Passing", "Not passing", "Run all tests", "What we found", "Site map", "What the explorer knows", "Screens found", "Show all 41", "checks"]) expect(text).not.toContain(banned);
        if (SHOTS) await shot("outcome-light-desktop.png");
    });

    it("gives every node the number of test cases it lists, and the numbers add up to the total", async () => {
        await open("full");
        await expandAll();
        let sum = 0;
        const n = await items().count();
        for (let i = 0; i < n; i++) {
            const item = items().nth(i);
            const badge = Number(await item.locator(":scope > .ot-row .ot-count").textContent());
            await item.locator(":scope > .ot-row .ot-title").click();
            expect(await item.getAttribute("aria-selected")).toBe("true");
            const title = await item.locator(":scope > .ot-row .ot-title").textContent();
            await expect.poll(() => page.getByTestId("outcome-cases").locator("h4").textContent()).toBe(`Test cases on ${title} (${badge})`);
            expect(await shown().count()).toBe(badge);
            sum += badge;
        }
        expect(sum).toBe(FULL.cases.length);
        // Selecting the selected node again, or Show all, lists every case.
        await page.getByRole("button", { name: "Show all" }).click();
        expect(await shown().count()).toBe(16);
        expect(await page.locator('[role="treeitem"][aria-selected="true"]').count()).toBe(0);
    });

    it("moves through the tree by keyboard: one tab stop, arrows open, close and move, Home and End, Enter selects", async () => {
        await open("full");
        // Only the roots start open.
        expect(await items().count()).toBe(6);
        expect(await page.locator('[role="treeitem"][tabindex="0"]').count()).toBe(1);
        await page.getByRole("tree").locator('[tabindex="0"]').focus();
        expect(await focusedName()).toBe("Home");
        await page.keyboard.press("ArrowDown");
        expect(await focusedName()).toBe("Products");
        const products = page.locator('[role="treeitem"][data-path="/products"]');
        expect(await products.getAttribute("aria-expanded")).toBe("false");
        await page.keyboard.press("ArrowRight");
        expect(await products.getAttribute("aria-expanded")).toBe("true");
        expect(await focusedName()).toBe("Products");
        await page.keyboard.press("ArrowRight");
        expect(await focusedName()).toBe("Product: Travel mug");
        expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-level"))).toBe("3");
        await page.keyboard.press("ArrowLeft");
        expect(await focusedName()).toBe("Products");
        await page.keyboard.press("ArrowLeft");
        expect(await products.getAttribute("aria-expanded")).toBe("false");
        await page.keyboard.press("ArrowLeft");
        expect(await focusedName()).toBe("Home");
        await page.keyboard.press("End");
        expect(await focusedName()).toBe("About us");
        await page.keyboard.press("Home");
        expect(await focusedName()).toBe("Home");
        // Enter selects and lists the node's cases; the tab stop follows; Space on it again shows every case.
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        expect(await products.getAttribute("aria-selected")).toBe("true");
        expect(await shown().count()).toBe(3);
        expect(await page.locator('[role="treeitem"][tabindex="0"]').getAttribute("data-path")).toBe("/products");
        await page.keyboard.press(" ");
        expect(await shown().count()).toBe(16);
        // Tab leaves the tree in one press.
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => document.activeElement?.closest('[role="tree"]') === null)).toBe(true);
    });

    it("opens and closes a branch with the pointer", async () => {
        await open("full");
        const home = page.locator('[role="treeitem"][data-path="/"]');
        await home.locator(":scope > .ot-row .ot-chev").click();
        expect(await home.getAttribute("aria-expanded")).toBe("false");
        expect(await items().count()).toBe(1);
        // Opening or closing a branch does not select it.
        expect(await home.getAttribute("aria-selected")).toBe("false");
        await home.locator(":scope > .ot-row .ot-chev").click();
        expect(await items().count()).toBe(6);
    });

    it("opens a case to its preconditions, expected result or steps, and who can do it", async () => {
        await open("full");
        const auto = await caseRow("TC-010");
        expect(await auto.locator("summary .t-meta").textContent()).toBe("TC-010 · Critical priority");
        expect(await auto.locator(".oc-detail").isVisible()).toBe(false);
        await auto.locator("summary").click();
        const autoText = (await auto.locator(".oc-detail").textContent()) ?? "";
        for (const t of ["Before you start", "Signed in as a customer.", "Expected result", "REQ-8 Customers can place an order", "Can be automated"]) expect(autoText).toContain(t);
        expect(await auto.locator(".oc-steps").count()).toBe(0);

        const manual = await caseRow("TC-011");
        expect(await manual.locator("summary .t-meta").textContent()).toBe("TC-011 · Medium priority · Manual");
        await manual.locator("summary").click();
        expect(await manual.locator(".oc-steps > li").count()).toBe(2);
        expect(await manual.locator(".oc-steps").textContent()).toContain("Expected: Every field is announced with its label.");
        if (SHOTS) await shot("outcome-case-open.png");
    });

    it("narrows the one list by a search, and back", async () => {
        await open("full");
        await page.getByRole("searchbox", { name: "Search test cases" }).fill("sign in");
        await expect.poll(() => page.getByTestId("outcome-cases").locator("h4").textContent()).toBe("Test cases matching “sign in” (2)");
        // By page no more: each row names its page.
        expect(await shown().locator("summary .t-meta").allTextContents()).toEqual(["TC-012 · High priority · Sign in", "TC-014 · High priority · Your orders"]);
        await page.getByRole("searchbox").fill("no such case");
        expect(await page.getByText("No test case matches.").isVisible()).toBe(true);
        await page.getByRole("button", { name: "Show all" }).click();
        expect(await page.getByTestId("case-group").count()).toBe(11);
        expect(await page.getByRole("searchbox").inputValue()).toBe("");
    });

    it("leads from a case marked 'May be the same' to both side by side, by keyboard too (owner 2027-01-01)", async () => {
        for (const width of [1280, 375]) {
            await page.setViewportSize({ width, height: 900 });
            await open("alike");
            // Nothing is hidden: the count holds both of each pair.
            expect(await page.locator("h3").first().textContent()).toMatch(/^18 test cases for /);
            const row = await caseRow("TC-012-2 · ");
            expect(await row.locator("summary .t-meta").textContent()).toBe("TC-012-2 · Low priority · May be the same as TC-012");
            await row.locator("summary").click();
            if (SHOTS) await shot(`outcome-alike-row-${width}.png`);
            await row.getByRole("button", { name: "Show them together" }).press("Enter");
            const heading = page.getByTestId("outcome-cases").locator("h4");
            await expect.poll(() => heading.textContent()).toBe("Test cases that may be the same (2)");
            expect(await heading.evaluate((h) => h === document.activeElement)).toBe(true);
            expect((await shown().locator("summary .t-meta").allTextContents()).map((t) => t.split(" ")[0])).toEqual(["TC-012", "TC-012-2"]);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            await page.getByRole("button", { name: "Show all" }).click();
            await page.getByTestId("outcome-first").locator("summary", { hasText: "4 test cases may be the same as another one" }).click();
            await page.getByRole("button", { name: "Show them", exact: true }).click();
            // Each pair together, whatever the priority.
            expect((await shown().locator("summary .t-meta").allTextContents()).map((t) => t.split(" ")[0])).toEqual(["TC-004", "TC-004-2", "TC-012", "TC-012-2"]);
            if (SHOTS) await shot(`outcome-alike-list-${width}.png`);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations.map((v) => v.id)).toEqual([]);
    });

    it("shows every case's numbered steps, its test data with a missing value highlighted, what the check flagged, and the requirements with no case (sheet items 31-33)", async () => {
        await open("checked");
        const first = page.getByTestId("outcome-first");
        expect(await first.locator("summary").allTextContents()).toEqual(["1 test case needs a look", "2 requirements have no test case", "5 addresses could not be opened"]);
        expect(await page.getByTestId("outcome-uncovered").locator("li").allTextContents()).toEqual(["REQ-4 Customers can save a wish list", "REQ-9 Refunds reach the card in five days"]);
        // From the row to the case it is about.
        await first.locator("summary").first().click();
        await first.getByRole("button", { name: "Show it" }).click();
        expect(await shown().count()).toBe(1);
        const auto = await caseRow("TC-010");
        expect(await auto.locator("summary .badge").textContent()).toBe("Needs a look");
        await auto.locator("summary").click();
        expect(await auto.locator(".oc-steps > li").count()).toBe(2);
        expect(await auto.locator(".oc-data > li").allTextContents()).toEqual(["Valid Postcode: SW1A 1AA", "Invalid Postcode: 12", "Valid Gift card number: Missing, fill in before running"]);
        expect(await auto.locator("mark.oc-data-missing").count()).toBe(1);
        expect(await auto.getByTestId("case-flags").textContent()).toBe("Test data “Coupon” has no value and is not marked missing");
        const axe = await new AxeBuilder({ page }).include('[data-testid="case-outcome"]').analyze();
        expect(axe.violations.map((v) => v.id)).toEqual([]);
        if (SHOTS) await shot("outcome-case-checked.png");
        await page.getByRole("button", { name: "Show all" }).click();
        expect(await (await caseRow("TC-009")).locator("summary .badge").count()).toBe(0);
    });

    it("opens the tree's root even when its pages arrive after the first render, so the tree shows the pages the header counts (fresh review 2, step 2)", async () => {
        await open("full", "&grow=1");
        await page.locator("body[data-grown]").waitFor({ state: "attached" });
        // The root's own pages are listed without a click: the header's 12 pages are not hidden behind one "/" node.
        const children = FULL.tree.filter((n) => n.parent === "/").map((n) => n.node);
        expect(children.length).toBeGreaterThan(1);
        for (const p of children) expect(await page.locator(`[role="treeitem"][data-path="${p}"]`).isVisible(), p).toBe(true);
        expect(await page.locator('[role="treeitem"][data-path="/"]').getAttribute("aria-expanded")).toBe("true");
        // The person can still close it, and it stays closed.
        await page.locator('[role="treeitem"][data-path="/"] > .ot-row .ot-chev').click();
        expect(await items().count()).toBe(1);
    });

    it("folds the requirements with no test case under their count, so the test cases are not pushed down (fresh review 2, step 2)", async () => {
        await open("checked");
        const row = page.getByTestId("outcome-first").locator("summary", { hasText: "2 requirements have no test case" });
        const list = page.getByTestId("outcome-uncovered").locator("li").first();
        expect(await list.isVisible()).toBe(false);
        await row.focus();
        await page.keyboard.press("Enter");
        expect(await list.isVisible()).toBe(true);
        const axe = await new AxeBuilder({ page }).include('[data-testid="case-outcome"]').analyze();
        expect(axe.violations.map((v) => v.id)).toEqual([]);
        await page.setViewportSize({ width: 375, height: 800 });
        try {
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        } finally {
            await page.setViewportSize({ width: 1280, height: 900 });
        }
    });

    it("says a stopped run kept what it found", async () => {
        await open("stopped");
        expect(await page.getByTestId("outcome-run-note").textContent()).toBe("The last run was stopped. It kept the 3 pages and 4 test cases it found before then.");
        expect(await page.getByTestId("outcome-summary").textContent()).toMatch(/^11 of the 12 pages/);
        expect(await page.getByTestId("outcome-missing").count()).toBe(0);
        if (SHOTS) await shot("outcome-stopped.png");
    });

    it("shows a calm empty state before any run, while the first run explores and when it stopped with nothing", async () => {
        await open("empty");
        expect(await page.getByTestId("case-outcome").getByRole("heading", { name: "Not explored yet" }).count()).toBe(1);
        expect(await page.getByRole("tree").count()).toBe(0);
        expect(await page.getByTestId("outcome-download").count()).toBe(0);
        expect(await page.getByTestId("outcome-summary").count()).toBe(0);
        expect(await page.getByRole("button", { name: "Explore" }).count()).toBe(1);
        if (SHOTS) await shot("outcome-empty.png");

        await open("running-empty");
        expect(await page.getByRole("heading", { name: "Exploring the application" }).count()).toBe(1);
        expect(await page.getByTestId("outcome-download").count()).toBe(0);

        await open("stopped-empty");
        expect(await page.getByRole("heading", { name: "The run was stopped before it found a page" }).count()).toBe(1);
        expect(await page.getByRole("button", { name: "Explore" }).count()).toBe(1);
    });

    it("has no download button for a person who may not export", async () => {
        await open("full", "&download=0");
        expect(await page.getByTestId("outcome-download").count()).toBe(0);
        expect(await page.getByTestId("outcome-summary").count()).toBe(1);
    });

    it("fits a phone-sized screen: one column, no sideways scrolling, touch-sized rows", async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        try {
            await open("full");
            await page.locator('[role="treeitem"][data-path="/products"] > .ot-row .ot-title').click();
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            const tree = await page.getByRole("tree").boundingBox();
            const cases = await shown().first().boundingBox();
            expect(cases!.y).toBeGreaterThanOrEqual(tree!.y + tree!.height - 1);
            for (const h of await page.locator(".ot-row").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))) expect(h).toBeGreaterThanOrEqual(44);
            const dl = await page.getByTestId("outcome-download").boundingBox();
            expect(dl!.height).toBeGreaterThanOrEqual(44);
            if (SHOTS) {
                await page.emulateMedia({ colorScheme: "light" });
                await shot("outcome-light-phone.png");
                await page.emulateMedia({ colorScheme: "dark" });
                await shot("outcome-dark-phone.png");
            }
        } finally {
            await page.emulateMedia({ colorScheme: null });
            await page.setViewportSize({ width: 1280, height: 900 });
        }
    });

    it("has no accessibility violations in light and dark, with a node selected and a case open, and when empty", async () => {
        try {
            for (const scheme of ["light", "dark"] as const) {
                await page.emulateMedia({ colorScheme: scheme });
                await open("full");
                await expandAll();
                await page.locator('[role="treeitem"][data-path="/checkout"] > .ot-row .ot-title').click();
                await (await caseRow("TC-011")).locator("summary").click();
                if (SHOTS) await shot(`outcome-${scheme}-desktop-selected.png`);
                const full = await new AxeBuilder({ page }).analyze();
                expect(full.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
                await open("empty");
                const empty = await new AxeBuilder({ page }).analyze();
                expect(empty.violations.map((v) => v.id)).toEqual([]);
                if (SHOTS && scheme === "dark") {
                    await open("full");
                    await shot("outcome-dark-desktop.png");
                }
            }
        } finally {
            await page.emulateMedia({ colorScheme: null });
        }
    });

    it("names requirement areas as areas, never as pages, and shows an area's name once (F3 round 2 M5, L11)", async () => {
        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
            await open("requirements");
            expect(await page.locator("h3").first().textContent()).toBe("6 test cases for 3 requirement areas");
            expect(await page.getByTestId("outcome-cases").locator("h4").textContent()).toBe("Test cases by requirement area (6)");
            // The areas are the groups; there is no page, so no page tree.
            expect(await page.getByRole("tree").count()).toBe(0);
            expect(await page.getByTestId("case-group").locator("summary").first().textContent()).toBe("REQ-1 Sign in2 test cases");
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            if (SHOTS) await shot(`requirements-areas-${width === 390 ? "phone" : "desktop"}.png`);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        await open("full");
        expect(await page.getByTestId("outcome-cases").locator("h4").textContent()).toBe("Test cases by page (16)");
    });

    it("tells two cases with one title apart by their own start page (F3 round 2 L10)", async () => {
        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
            await open("same-title");
            expect(await page.getByTestId("case-group").locator("li summary .t-meta").allTextContents()).toEqual(["TC-001 · High priority · starts on /basket", "TC-002 · High priority · starts on /basket/mini", "TC-003 · High priority"]);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            if (SHOTS) await shot(`same-title-${width === 390 ? "phone" : "desktop"}.png`);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations.map((v) => v.id)).toEqual([]);
    });

    it("logged no errors in the page", () => {
        expect(consoleErrors).toEqual([]);
    });
});
