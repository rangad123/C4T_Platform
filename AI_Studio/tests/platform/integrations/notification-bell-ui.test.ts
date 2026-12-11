/**
 * The notification bell in the top bar (web/src/components/NotificationBell.tsx), at phone width: the unread count, the list,
 * choosing a notice marks it read and opens its page, "Mark all read", Escape, and axe in both colour schemes. Port 9711.
 *
 * Requires web/dist (build inside the browser lock):
 *   node scripts/with-lock.mjs browser -- node node_modules/vite/bin/vite.js build web
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/integrations/notification-bell-ui.test.ts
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
import { NotificationStore } from "../../../src/platform/alerts/notification-store.js";
import { buildServer } from "../../../src/platform/server.js";

const PORT = 9711;
const BASE = `http://localhost:${PORT}`;
let dir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let pid = "";
let firstId = "";

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-bell-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "bell-ui-secret-key-0123456789", HOST: "localhost", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "localhost" });
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    page = await context.newPage();
    const setup = await context.request.post(`${BASE}/api/auth/setup`, { data: { email: "owner@example.com", name: "Olga", password: "a fine long password" } });
    expect(setup.status(), await setup.text()).toBe(201);
    const olga = platform.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'owner@example.com'")!.id;
    pid = platform.repo.createProject({ name: "Bell shop" }).id as string;
    const store = new NotificationStore(platform.sql);
    firstId = await store.add({ userId: olga, projectId: pid, kind: "assigned", title: "BUG-3 was assigned to you", body: "Checkout fails", href: `#/projects/${pid}` });
    await store.add({ userId: olga, projectId: pid, kind: "retest", title: "BUG-4 is ready for your retest", body: "Search is slow", href: `#/projects/${pid}` });
    await store.add({ userId: "someone-else", kind: "assigned", title: "Not for Olga" });
}, 60_000);

afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

async function axe(what: string) {
    for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(400);
        const r = await new AxeBuilder({ page }).analyze();
        expect(r.violations.map((v) => `${what} (${scheme}): ${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: null });
}

describe("the notification bell", () => {
    it("shows the unread count, lists the person's notices, and fits a phone", async () => {
        await page.goto(`${BASE}/#/`);
        const bell = page.getByRole("button", { name: "Notifications, 2 unread" });
        await pwExpect(bell).toBeVisible();
        await pwExpect(bell).toContainText("2");
        await bell.click();
        const panel = page.getByRole("dialog", { name: "Notifications" });
        await pwExpect(panel.getByRole("button", { name: /BUG-4 is ready for your retest/ })).toBeVisible();
        await pwExpect(panel.getByRole("button", { name: /BUG-3 was assigned to you/ })).toBeVisible();
        await pwExpect(panel.getByText("Not for Olga")).toHaveCount(0);
        const box = (await panel.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        await axe("bell open");

        await page.keyboard.press("Escape");
        await pwExpect(panel).toHaveCount(0);
        await pwExpect(bell).toBeFocused();
    });

    it("marks a notice read when chosen and opens its page", async () => {
        await page.getByRole("button", { name: /^Notifications/ }).click();
        await page.getByRole("dialog", { name: "Notifications" }).getByRole("button", { name: /BUG-3 was assigned to you/ }).click();
        await pwExpect(page).toHaveURL(new RegExp(`#/projects/${pid}$`));
        await pwExpect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();
        expect(platform.db.get<{ read_at: string | null }>("SELECT read_at FROM notifications WHERE id = ?", firstId)!.read_at).not.toBeNull();
    });

    it("marks all read", async () => {
        await page.getByRole("button", { name: "Notifications, 1 unread" }).click();
        await page.getByRole("button", { name: "Mark all read" }).click();
        await pwExpect(page.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
        expect(platform.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL AND user_id <> 'someone-else'")!.n).toBe(0);
    });
});
