/**
 * The agent page's checks before a run (PF-DRYRUN), in a real browser against the real built UI and a real platform (local mode):
 *   - opening an agent's Outcome page, and pressing Check again, sends no request that changes anything (no POST, PUT, PATCH or DELETE);
 *   - while the checks say a required item is not ready, Run is disabled and says why next to it; once they are ready, Run is the link again.
 * Port 7893. Requires web/dist:
 *   node scripts/with-lock.mjs build,browser -- sh -c "npx vite build web && npx vitest run tests/preflight-dryrun-ui.test.ts"
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../src/config.js";
import type { PreflightResult } from "../src/engine/preflight/types.js";
import { bootstrap, type Platform } from "../src/platform/bootstrap.js";
import { buildServer } from "../src/platform/server.js";
import { routes } from "../web/src/lib/router.js";

const PORT = 7893;
const BASE = `http://localhost:${PORT}`;

let dir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let pid = "";
const writes: string[] = [];

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf-dryrun-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, HOST: "localhost", PORT: String(PORT), LLM_PROVIDER: "anthropic", SCHEDULER_ENABLED: "false", EXECUTION_MODE: "local", SECRET_KEY: "pf-dryrun-ui-secret-0123456789abcdef" } as never));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "localhost" });
    // No application address and no AI key: the checks say this agent cannot run yet.
    pid = platform.repo.createProject({ name: "Dry Run Store", platforms: ["web"], testingModes: ["agent"] }).id as string;
    const put = await fetch(`${BASE}/api/projects/${pid}/testing-agents`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agents: ["ux", "security"] }) });
    expect(put.status).toBe(200);
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on("request", (r) => {
        if (r.method() !== "GET" && r.method() !== "HEAD" && r.method() !== "OPTIONS") writes.push(`${r.method()} ${r.url()}`);
    });
}, 120_000);

afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
}, 60_000);

describe("the agent page's checks before a run", () => {
    it("opening the Outcome page and pressing Check again send no request that changes anything", async () => {
        writes.length = 0;
        const asked = page.waitForRequest((r) => r.url().endsWith(`/workspace/ux/preflight`));
        await page.goto(`${BASE}/${routes.projectAgent(pid, "ux")}`);
        expect((await asked).method()).toBe("GET");
        await pwExpect(page.getByTestId("preflight-verdict")).toBeVisible();
        const again = page.waitForRequest((r) => r.url().endsWith(`/workspace/ux/preflight`));
        await page.getByTestId("preflight-retry").click();
        expect((await again).method()).toBe("GET");
        await pwExpect(page.getByTestId("preflight-retry")).toBeEnabled();
        expect(writes).toEqual([]);
    }, 60_000);

    it("while a required item is not ready, Run is disabled and says why beside it", async () => {
        await page.goto("about:blank");
        await page.goto(`${BASE}/${routes.projectAgent(pid, "ux")}`);
        await pwExpect(page.getByText("This agent cannot run yet")).toBeVisible();
        const run = page.getByTestId("run-blocked");
        await pwExpect(run).toBeDisabled();
        await pwExpect(page.getByTestId("run-blocked-why")).toContainText(/^Cannot run yet: .+ is not ready \(see Checks before the run\)\.$/);
        await pwExpect(run).toHaveAttribute("aria-describedby", "run-blocked-why");
        await pwExpect(page.getByTestId("place-head").getByRole("link", { name: "Run", exact: true })).toHaveCount(0);
    }, 60_000);

    it("a Check again that fails, or another agent's page still checking, does not keep Run blocked by an old answer", async () => {
        await page.goto("about:blank");
        await page.goto(`${BASE}/${routes.projectAgent(pid, "ux")}`);
        await pwExpect(page.getByTestId("run-blocked")).toBeVisible();
        await page.route("**/workspace/ux/preflight", (r) => r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "The checks are already being made for this project. Wait for them to finish." }) }));
        await page.route("**/workspace/security/preflight", () => undefined); // never answers
        try {
            await page.getByTestId("preflight-retry").click();
            await pwExpect(page.getByTestId("run-blocked")).toHaveCount(0);
            await pwExpect(page.getByTestId("place-head").getByRole("link", { name: "Run", exact: true })).toBeVisible();
            await page.unroute("**/workspace/ux/preflight");
            await page.getByTestId("preflight-retry").click();
            await pwExpect(page.getByTestId("run-blocked")).toBeVisible();
            await page.evaluate((h) => (location.hash = h), routes.projectAgent(pid, "security"));
            await pwExpect(page.getByTestId("preflight-check")).toBeVisible();
            await pwExpect(page.getByTestId("run-blocked")).toHaveCount(0);
        } finally {
            await page.unroute("**/workspace/ux/preflight");
            await page.unroute("**/workspace/security/preflight");
        }
    }, 60_000);

    it("once the checks are ready, Run is the link that starts a run", async () => {
        const ready: PreflightResult = { version: 1, agentId: "ux", mode: "generate", checkedAt: new Date().toISOString(), durationMs: 1, where: "server", items: [{ id: "ai.provider", label: "AI provider configuration", kind: "ai-provider", level: "required", result: "ready", owner: "user", recovery: { attempted: false }, site: "server" }], readiness: "ready", reducedCoverage: [] };
        await page.route("**/workspace/ux/preflight", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ready) }));
        try {
            await page.goto("about:blank");
            await page.goto(`${BASE}/${routes.projectAgent(pid, "ux")}`);
            await pwExpect(page.getByText("Everything this agent needs is ready.")).toBeVisible();
            await pwExpect(page.getByTestId("place-head").getByRole("link", { name: "Run", exact: true })).toHaveAttribute("href", routes.newProject({ project: pid, agent: "ux" }));
            await pwExpect(page.getByTestId("run-blocked")).toHaveCount(0);
        } finally {
            await page.unroute("**/workspace/ux/preflight");
        }
    }, 60_000);
});
