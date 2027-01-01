/**
 * The Responsive UI agent's layout problems and "did not start" in a real browser (PF4), with runs seeded as the engine and preflight
 * leave them (tests/fixtures/responsive-report-fixture.ts):
 *
 *   - Outcome of a run: "Checked …" counts only the pages and sizes that ran; each layout problem opens to its page, exact size, observed /
 *     expected / actual, impact, fix, steps and its pictures captioned with size and step; the size that could not run is "Could not run";
 *   - a run that did not start: an environment callout with the reason and the fix, "Nothing was tested and no AI was used", no grid
 *     and no "No layout issues";
 *   - axe light and dark, and no sideways scroll at 375 px.
 *
 * Requires web/dist:
 *   node scripts/with-lock.mjs build -- npm run build:web
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/reports/responsive-report-ui.test.ts
 * Port 7814. Screenshots go to AGENT_SHOTS (default c4t-scratch/preflight-responsive/pf4/ui beside the repository).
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
import { routes } from "../../../web/src/lib/router.js";
import { seedResponsive, type Seeded } from "../../fixtures/responsive-report-fixture.js";

const PORT = 7814;
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.AGENT_SHOTS ?? path.resolve(REPO_ROOT, "../../c4t-scratch/preflight-responsive/pf4/ui");
let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let s: Seeded;
const consoleErrors: string[] = [];

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-responsive-report-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "responsive-report-ui-secret-0123456789", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    browser = await chromium.launch();
    s = await seedResponsive(platform, "Responsive Store");
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on("console", (m) => {
        // The seeded pictures are tiny stand-in JPEGs; a picture that does not decode is not what this test looks at.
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
    await pwExpect(page.getByTestId("place-head").locator("h2")).toHaveText("Responsive UI Testing Agent");
}
async function shot(name: string) {
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(SHOTS, name), fullPage: true, animations: "disabled" });
}
async function axe(what: string, area = "[data-testid=responsive-outcome]") {
    for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(400);
        const r = await new AxeBuilder({ page }).include(area).analyze();
        expect(r.violations.map((v) => `${what} (${scheme}): ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: "light" });
}
async function at375(name: string) {
    await page.setViewportSize({ width: 375, height: 800 });
    try {
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        await shot(name);
    } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
    }
}

describe("the Responsive UI agent's layout problems (PF4)", () => {
    it("a run: what was tested, each problem with size, behaviour, fix, steps and captioned pictures", async () => {
        await visit(routes.projectAgentRun(s.pid, "responsive-ui", s.run));
        await pwExpect(page.getByTestId("responsive-tested")).toContainText("Checked 2 pages on 4 screen sizes (1 page only partly checked), from 320 to 1280 pixels wide.");
        const items = page.getByTestId("responsive-problem");
        await pwExpect(items).toHaveCount(2);
        const cart = items.nth(0);
        await pwExpect(cart).toContainText("The cart scrolls sideways on small phones");
        await pwExpect(cart).toContainText("High");
        await cart.locator("summary").first().click();
        await pwExpect(cart.getByTestId("finding-size")).toBeHidden();
        await cart.getByText("Technical details").click();
        await pwExpect(cart.getByTestId("finding-size")).toHaveText("Small mobile 320 × 568, Standard mobile 390 × 844");
        for (const t of ["412 px wide in a 320 px window", "no sideways scrolling", "Visitors must scroll sideways", "cannot see the price column", "overflow-x: auto", "Add a Travel mug to the cart.", "1 picture was not kept."]) await pwExpect(cart).toContainText(t);
        expect(await cart.locator("figcaption").allTextContents()).toEqual(["Small mobile, after step 1", "Desktop, to compare", "Small mobile, after step 2", "Standard mobile, after step 2"]);
        const grid = page.getByTestId("responsive-grid");
        await grid.locator("summary").first().click();
        const row = grid.locator("tbody tr", { has: page.locator("th", { hasText: /^\/cart( · signed in)?$/ }) });
        await pwExpect(row.getByTestId("cell-tablet-p")).toContainText("Could not run");
        await pwExpect(row.getByTestId("cell-mobile-s")).toContainText("Problems");
        await pwExpect(row.getByTestId("cell-desktop")).toContainText("No problems");
        await pwExpect(page.getByTestId("responsive-unchecked")).toContainText("could not start");
        await pwExpect(page.getByTestId("responsive-not-started")).toHaveCount(0);
        await axe("responsive run with layout problems");
        await shot("run-findings.png");
        await at375("run-findings-375.png");
    });

    it("a run that did not start: the cause and the fix as an environment problem, nothing about the app", async () => {
        await visit(routes.projectAgentRun(s.pid, "responsive-ui", s.blocked));
        const main = page.locator("main");
        await pwExpect(main).toContainText("This run did not start");
        await pwExpect(main).toContainText("Nothing was tested and no AI was used.");
        await pwExpect(main).toContainText("Chromium is installed but the system libraries it needs");
        await pwExpect(main).toContainText("On that computer, run: sudo npx playwright install-deps chromium");
        await pwExpect(page.getByTestId("responsive-grid")).toHaveCount(0);
        expect(await main.innerText()).not.toMatch(/No layout issues|Not run yet|No pages checked yet/);
        await axe("responsive run that did not start", "main");
        await shot("run-not-started.png");
        await at375("run-not-started-375.png");
        expect(consoleErrors).toEqual([]);
    });
});
