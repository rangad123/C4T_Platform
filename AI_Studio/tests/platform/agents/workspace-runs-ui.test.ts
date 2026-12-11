/**
 * The Agent Workspace's status and runs in a real browser (lane SI-3):
 * - a status that is being followed keeps being followed after one failed look: the agent page's badge turns from Running to Done;
 * - an agent's Runs list names each run status once in its key ("Done", not one entry per "Done 2 hours ago");
 * - nothing scrolls sideways at 390 px on the Workspace, an agent's Runs list and one run.
 *
 * Runs are seeded, so no AI and no exploring browser are needed. Port 7863. Requires web/dist:
 *   node scripts/with-lock.mjs build -- npm run build:web
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/agents/workspace-runs-ui.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS, type JobStatus } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { routes } from "../../../web/src/lib/router.js";

const PORT = 7863;
const BASE = `http://127.0.0.1:${PORT}`;

let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;

async function project(name: string): Promise<string> {
    const id = platform.repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
    platform.repo.createApplication(id, "http://127.0.0.1:7869", { ...DEFAULT_JOB_OPTIONS });
    const r = await fetch(`${BASE}/api/projects/${id}/testing-agents`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agents: ["ux"] }) });
    expect(r.status).toBe(200);
    return id;
}
async function run(pid: string, status: JobStatus, finishedHoursAgo?: number): Promise<string> {
    const j = await platform.repo.createJob(pid, platform.repo.getLatestApplicationPublic(pid)!.id as string, { ...DEFAULT_JOB_OPTIONS, agentId: "ux" as never });
    platform.repo.setJobStatus(j.id, status);
    if (finishedHoursAgo !== undefined) platform.db.run("UPDATE generation_jobs SET finished_at = ? WHERE id = ?", new Date(Date.now() - finishedHoursAgo * 3_600_000).toISOString(), j.id);
    return j.id as string;
}
async function visit(hash: string) {
    await page.goto("about:blank");
    await page.goto(`${BASE}/${hash}`);
    await pwExpect(page.locator("h1").first()).toBeVisible();
}
async function noSidewaysScroll() {
    await page.setViewportSize({ width: 390, height: 844 });
    try {
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
    }
}

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-ws-runs-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "test-secret-key-0123456789", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
}, 120_000);

afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("the Workspace's status and runs", () => {
    it("a run's status keeps being followed after one failed look: Running turns into Done", async () => {
        const pid = await project("Blip Store");
        const going = await run(pid, "GENERATING");
        // The agent page's own card: its first look answers, the next one fails (a network blip), the ones after it answer again.
        let looks = 0;
        await page.route(/\/api\/projects\/[^/]+\/workspace\?agent=ux$/, (r) => (++looks === 2 ? r.abort() : r.continue()));
        try {
            await visit(routes.projectAgent(pid, "ux"));
            const subtitle = page.locator(".badge", { hasText: /^Running|^Waiting/ }).first();
            await pwExpect(subtitle).toBeVisible();
            await pwExpect.poll(() => looks, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
            platform.repo.setJobStatus(going, "COMPLETED");
            await pwExpect(page.locator(".badge", { hasText: /^Done/ }).first()).toBeVisible({ timeout: 20_000 });
        } finally {
            await page.unroute(/\/api\/projects\/[^/]+\/workspace\?agent=ux$/);
        }
    }, 60_000);

    it("the Runs list's key names each status once, and nothing scrolls sideways at 390 px", async () => {
        const pid = await project("Key Store");
        await run(pid, "COMPLETED", 50);
        await run(pid, "COMPLETED", 3);
        const last = await run(pid, "FAILED", 1);
        await visit(routes.projectAgent(pid, "ux", "runs"));
        await pwExpect(page.getByTestId("agent-runs").locator("li")).toHaveCount(3);
        await page.getByRole("button", { name: "About the run statuses" }).click();
        const words = await page.locator(".tt-key-word").allTextContents();
        // Newest run first, as the list is.
        expect(words).toEqual(["Failed:", "Done:"]);
        await page.keyboard.press("Escape");
        await noSidewaysScroll();
        await visit(routes.project(pid));
        await pwExpect(page.getByTestId("workspace")).toBeVisible();
        await noSidewaysScroll();
        await visit(routes.projectAgentRun(pid, "ux", last));
        await noSidewaysScroll();
    }, 60_000);
});
