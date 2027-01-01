/**
 * The Localization Testing Agent's page in a real browser:
 *
 *   - Outcome: the findings to review (severity, confidence, page, language, element, evidence, its kept picture; text from a page is shown
 *     as text, never run), then the page × language grid, and the plain notes for a run that saved no report or stopped;
 *   - Settings: the language picker (at least two, the source language only among the chosen, how the site picks its language) saves, and the
 *     run form starts from it and sends `localizationChecks` with `localizationSettings`;
 *   - axe in light and dark, and no sideways scroll at 375 px.
 *
 * The platform is real; the runs are seeded as the adapter leaves them (tests/fixtures/l10n-seed.ts). Port 7851. Requires web/dist:
 *   node scripts/with-lock.mjs build -- npx vite build web
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/agents/agent-localization-ui.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { routes } from "../../../web/src/lib/router.js";
import { seedLocalization, type L10nSeeded } from "../../fixtures/l10n-seed.js";

const PORT = 7851;
const BASE = `http://127.0.0.1:${PORT}`;
let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let s: L10nSeeded;
const consoleErrors: string[] = [];

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-l10n-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "agent-localization-secret-0123456789", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "true" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    browser = await chromium.launch();
    s = await seedLocalization(platform, "Garden Store");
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
    await pwExpect(page.getByTestId("place-head").locator("h2")).toHaveText("Localization Testing Agent");
}
async function axe(what: string) {
    for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(400);
        const r = await new AxeBuilder({ page }).analyze();
        expect(r.violations.map((v) => `${what} (${scheme}): ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: "light" });
}
async function at375() {
    await page.setViewportSize({ width: 375, height: 800 });
    try {
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
    }
}

describe("the Localization Testing Agent's page", () => {
    it("Outcome: the findings to review with their evidence and picture, then each page in each language, then the notes", async () => {
        await visit(routes.projectAgent(s.pid, "localization"));
        const findings = page.getByTestId("l10n-finding");
        await pwExpect(findings).toHaveCount(3);
        // Closed, a problem is its name, languages and pages; opened, what to do; the element and the measurements one fold deeper.
        await pwExpect(findings.first().getByText("What to do:")).toBeHidden();
        for (const d of await findings.locator("> details > summary").all()) await d.click();
        await pwExpect(findings.first().getByText("What to do:")).toBeVisible();
        await pwExpect(findings.first().getByText("Expected", { exact: true })).toBeHidden();
        for (const d of await findings.getByText("Technical details").all()) await d.click();
        const lang = findings.filter({ hasText: "no lang attribute" }).first();
        await pwExpect(lang).toContainText("Major");
        await pwExpect(lang).toContainText("/de/about");
        const overflow = findings.filter({ hasText: "nav a.cta" });
        await pwExpect(overflow).toContainText("Low confidence");
        await pwExpect(overflow.locator("img")).toHaveCount(1);
        // What a page said is text: the element named in a finding is never run as markup.
        const leaked = findings.filter({ hasText: "<img src=x onerror=alert(1)>" });
        await pwExpect(leaked).toHaveCount(1);
        await pwExpect(leaked.locator("img")).toHaveCount(0);
        await pwExpect(leaked).not.toContainText("ana.keller@example.com");
        const grid = page.getByTestId("l10n-grid");
        await grid.getByText("Pages in each language").first().click();
        expect(await grid.locator("thead th").allTextContents()).toEqual(["Page", "en · source", "de", "fr"]);
        const row = (p: string) => grid.locator("tbody tr", { has: page.locator("th", { hasText: new RegExp(`^${p.replace(/\//g, "\\/")}$`) }) });
        // One row per page (/en/about and /de/about are /about), a cell per language; fr was checked on no page but the home page.
        await pwExpect(grid.locator("tbody tr")).toHaveCount(2);
        await pwExpect(row("/").getByTestId("cell-en")).toContainText("Checked");
        await pwExpect(row("/about").getByTestId("cell-en")).toContainText("Checked");
        await pwExpect(row("/about").getByTestId("cell-de")).toContainText("To review (1)");
        await pwExpect(row("/about").getByTestId("cell-fr")).toContainText("Not checked");
        // Only the latest run's notes (the stopped scan's); the older runs' say nothing about what is shown now.
        await pwExpect(page.getByTestId("l10n-outcome")).toContainText("The scan could not check everything it was asked to.");
        await pwExpect(page.getByTestId("l10n-outcome")).not.toContainText("This run saved no localization report");
        await pwExpect(page.getByTestId("l10n-outcome")).toContainText("Each one is for a person to judge; none of it is a failed test.");
        await overflow.locator("img").scrollIntoViewIfNeeded();
        await pwExpect.poll(() => overflow.locator("img").evaluate((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0)).toBe(true);
        // The report says the same at length: folded below.
        await pwExpect(page.getByTestId("agent-report")).toBeHidden();
        await page.getByText("Full report, to read or download").click();
        await pwExpect(page.getByTestId("agent-report")).toBeVisible();
        await axe("localization outcome");
        await at375();
    });

    it("Runs: its runs only, each opening that run's part", async () => {
        await visit(routes.projectAgent(s.pid, "localization", "runs"));
        await pwExpect(page.getByTestId("agent-runs").locator("li")).toHaveCount(5);
        await visit(routes.projectAgentRun(s.pid, "localization", s.none));
        await pwExpect(page.getByTestId("l10n-outcome")).toContainText("No pages checked yet");
        await pwExpect(page.getByTestId("l10n-outcome")).toContainText("This run saved no localization report");
        await visit(routes.projectAgentRun(s.pid, "localization", s.fresh));
        await pwExpect(page.getByTestId("l10n-finding")).toHaveCount(2);
        await axe("localization run");
    });

    it("Settings: the picker needs two languages, keeps the source among them, saves, and prefills the run form", async () => {
        await visit(routes.projectAgent(s.pid, "localization", "settings"));
        const d = page.getByTestId("agent-defaults");
        const picker = d.getByTestId("locale-picker");
        await pwExpect(picker.getByRole("checkbox", { name: /German/ })).toBeChecked();
        await pwExpect(picker.getByRole("checkbox", { name: /English/ })).toBeChecked();
        await pwExpect(picker.getByRole("radio", { name: /In the address path/ })).toBeChecked();
        await pwExpect(picker.getByText("The language is the first part of the address, as in /de/about.")).toBeVisible();
        // One language is not enough: the sentence says so, and Save refuses.
        await picker.getByRole("checkbox", { name: /German/ }).uncheck();
        await pwExpect(picker.getByTestId("locale-problem")).toHaveText("Choose at least two languages: the source language and one to compare it with.");
        await d.getByRole("button", { name: "Save" }).click();
        await pwExpect(d.locator(".callout-danger")).toContainText("Choose at least two languages");
        // The source language is chosen only from the chosen languages.
        await picker.getByRole("checkbox", { name: /French/ }).check();
        await picker.getByRole("checkbox", { name: /Spanish/ }).check();
        expect(await picker.getByLabel("Source language").locator("option").allTextContents()).toEqual(["English (en)", "French (fr)", "Spanish (es)"]);
        await picker.getByLabel("Source language").selectOption("fr");
        await picker.getByRole("checkbox", { name: /French/ }).uncheck();
        await pwExpect(picker.getByLabel("Source language")).toHaveValue("en");
        // The source moved with a word, not silently (round 9, l10nfix-6).
        await pwExpect(picker.getByTestId("source-moved")).toHaveText("French (fr) is no longer chosen, so the source language is now English (en). Choose another below if that is not the one the others are compared with.");
        await picker.getByRole("checkbox", { name: /French/ }).check();
        await picker.getByLabel("Source language").selectOption("fr");
        // Another language by hand: a tag, or a sentence saying what a tag looks like.
        await picker.getByLabel("Another language").fill("not a tag");
        await picker.getByRole("button", { name: "Add" }).click();
        await pwExpect(picker.getByRole("alert")).toContainText("Write a language as a tag such as en, de-DE or pt-BR.");
        await picker.getByLabel("Another language").fill("sv-FI");
        await picker.getByRole("button", { name: "Add" }).click();
        await pwExpect(picker.getByRole("checkbox", { name: /Swedish \(Finland\)/ })).toBeChecked();
        await picker.getByRole("radio", { name: /In a cookie/ }).check();
        await axe("localization settings");
        await at375();
        await d.getByRole("button", { name: "Save" }).click();
        await pwExpect(d.locator(".callout")).toContainText("Saved.");
        // What it uses shows the saved languages straight away, not "None saved yet" (round 9, l10nfix-3).
        await pwExpect(page.getByTestId("agent-setup").getByTestId("setup-locales")).toHaveText("en, es, fr, sv-FI (source: fr; the site picks its language by a cookie)");
        const saved = await (await fetch(`${BASE}/api/projects/${s.pid}/workspace/localization/settings`)).json();
        expect(saved.settings.localizationSettings).toEqual({ locales: ["en", "es", "fr", "sv-FI"], baselineLocale: "fr", localeStrategy: "cookie" });

        let sent: any;
        await page.route("**/api/projects/*/test-generation", async (r) => {
            sent = r.request().postDataJSON();
            await r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Stopped by the test." }) });
        });
        try {
            await page.goto("about:blank");
            await page.goto(`${BASE}/${routes.newProject({ project: s.pid, agent: "localization" })}`);
            const form = page.getByTestId("locale-picker");
            await pwExpect(form.getByLabel("Source language")).toHaveValue("fr");
            await pwExpect(form.getByRole("radio", { name: /In a cookie/ })).toBeChecked();
            await axe("localization run form");
            await page.locator("form button[type=submit]").click();
            await pwExpect.poll(() => sent?.localizationSettings).toEqual({ locales: ["en", "es", "fr", "sv-FI"], baselineLocale: "fr", localeStrategy: "cookie" });
            expect(sent).toMatchObject({ agentId: "localization", localizationChecks: true });
        } finally {
            await page.unroute("**/api/projects/*/test-generation");
        }
        expect(consoleErrors.filter((e) => !/Stopped by the test/.test(e))).toEqual([]);
    });

    it("Setup: the address, the sign-in and the saved languages, in words", async () => {
        await visit(routes.projectAgent(s.pid, "localization", "settings"));
        const setup = page.getByTestId("agent-setup");
        await pwExpect(setup).toContainText("http://localhost:4100");
        await pwExpect(setup.getByTestId("setup-locales")).toHaveText("en, es, fr, sv-FI (source: fr; the site picks its language by a cookie)");
        await pwExpect(setup.getByRole("link", { name: "Settings → Sign-in" })).toBeVisible();
        await axe("localization setup");
    });
});
