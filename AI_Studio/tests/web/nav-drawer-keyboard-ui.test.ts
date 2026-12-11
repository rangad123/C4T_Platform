/**
 * On a phone the navigation is a drawer. While it is closed, Tab must not walk through its links (they are off screen, so a
 * keyboard user would be lost); once opened, its links are reachable. Ports: 8931 platform + UI.
 *
 * Requires web/dist (build inside the browser lock):
 *   node scripts/with-lock.mjs browser -- node node_modules/vite/bin/vite.js build web
 *   node scripts/with-lock.mjs browser -- node node_modules/vitest/vitest.mjs run tests/web/nav-drawer-keyboard-ui.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../src/config.js";
import { bootstrap, type Platform } from "../../src/platform/bootstrap.js";
import { buildServer } from "../../src/platform/server.js";

const PORT = 8931;
let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-phone-nav-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "test-secret-key-0123456789", HOST: "127.0.0.1", PORT: String(PORT) }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
}, 60_000);

afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Where focus is after each of `n` Tab presses: inside the drawer or not. */
async function tabIntoSidebar(n: number) {
    const hits: boolean[] = [];
    for (let i = 0; i < n; i++) {
        await page.keyboard.press("Tab");
        hits.push(await page.evaluate(() => !!document.activeElement?.closest(".sidebar")));
    }
    return hits;
}

describe("the phone navigation drawer and the keyboard", () => {
    it("skips the closed drawer, and reaches its links once it is open", async () => {
        await page.goto(`http://localhost:${PORT}/#/`);
        await pwExpect(page.locator("h1").first()).toBeVisible();
        expect((await tabIntoSidebar(15)).some(Boolean)).toBe(false);

        await page.getByRole("button", { name: "Toggle navigation" }).click();
        const side = page.getByRole("complementary", { name: "Main navigation" });
        await pwExpect(side.getByRole("link", { name: "Projects", exact: true })).toBeVisible();
        // The drawer comes before the toggle in the page, so Shift+Tab from the toggle lands on its last link.
        await page.keyboard.press("Shift+Tab");
        expect(await page.evaluate(() => !!document.activeElement?.closest(".sidebar"))).toBe(true);
    });
});
