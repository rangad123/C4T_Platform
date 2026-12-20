/**
 * Sheet rows 34.3–34.5 and 35.3, 35.4, 35.7 in a real browser, end to end: a real platform, worker and UX Testing Agent run on a local
 * site with a scripted model (every AI reading counted), the Create test scripts step made to fail on the first run only.
 * - While a run is still finishing after its Create test scripts step failed (production's shape: exploration and journeys done,
 *   generation failed, validation skipped), its card and page say "Running 60%", not "Running 100%".
 * - The failed run's page and the agent's Outcome say where it stopped, why in plain words, the journeys that could not become test
 *   scripts (progress.journeys, when the run says), what Retry keeps, and offer Retry.
 * - Retry opens the new run, which explores nothing again (no page_visited, the same AI reading count) and completes.
 * The UX runs ask for AI screen review: without it the UX agent runs on fixed rules and the AI reads nothing (owner decision 30).
 * Port 7766 (platform), 6766 (site). Requires web/dist:
 *   node scripts/with-lock.mjs build,browser -- sh -c "npx vite build web && npx vitest run tests/platform/agents/agent-run-retry-ui.test.ts"
 * Set S2_SHOTS=<folder> to write screenshots there.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { Worker } from "../../../src/platform/worker.js";
import { routes } from "../../../web/src/lib/router.js";

const PORT = 7766;
const BASE = `http://localhost:${PORT}`;
const SITE = "http://localhost:6766";
const shots = process.env.S2_SHOTS;
const html = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const PAGES: Record<string, string> = {
    "/": html("Shop", `<nav><a href="/products">Products</a> <a href="/about">About</a></nav>`),
    "/products": html("Products", `<a href="/">Home</a>`),
    "/about": html("About us", `<a href="/">Home</a>`),
};
const site = http.createServer((req, res) => {
    const body = PAGES[new URL(req.url ?? "/", "http://x").pathname];
    if (!body) return void res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
});

const calls = { reading: 0 };
const scripted: LlmClient = {
    modelName: "scripted",
    model: undefined as never,
    usage: { inputTokens: 0, outputTokens: 0 },
    text: async () => "",
    object: (async ({ system }: { system: string }) => {
        if (/analysing a web application/.test(system)) {
            calls.reading++;
            return {
                siteType: "ecommerce",
                purpose: "A small shop",
                features: ["Browse products"],
                pagePurposes: [],
                journeys: [
                    { name: "Browse products", description: "Look at products", steps: ["Open products"], priority: "high", pages: ["/", "/products"], requiresAuth: false },
                    { name: "Read about the shop", description: "Read about us", steps: ["Open about"], priority: "medium", pages: ["/", "/about"], requiresAuth: false },
                ],
                authenticationMechanisms: [],
            };
        }
        if (/list what they state about its intended behaviour/.test(system)) return { rules: [], workflows: [], roles: [], transitions: [], entities: [] };
        return { scenarios: [] };
    }) as LlmClient["object"],
};

let dir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let worker: Worker;
let browser: Browser;
let page: Page;
let pid = "";
let scriptsBroken = false;
const consoleErrors: string[] = [];

const api = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(`${BASE}${url}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: /^[[{]/.test(text) ? JSON.parse(text) : text } as { status: number; body: any };
};
const finished = async (jobId: string) => {
    for (let i = 0; i < 1200; i++) {
        const j = (await api("GET", `/api/test-generation/${jobId}`)).body;
        if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(j.status)) return j;
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("the run did not finish");
};
async function shot(name: string) {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(shots, name), fullPage: true, animations: "disabled" });
}
async function visit(hash: string) {
    await page.goto("about:blank");
    await page.goto(`${BASE}/${hash}`);
    await pwExpect(page.locator("h1").first()).toBeVisible();
}
async function axe(what: string) {
    for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(400);
        const r = await new AxeBuilder({ page }).analyze();
        expect(r.violations.map((v) => `${what} (${scheme}): ${v.id}: ${v.nodes.map((x) => x.target.join(" ")).join(", ")}`)).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: null });
}

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    await new Promise<void>((r) => site.listen(6766, "localhost", r));
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "agent-run-retry-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, HOST: "localhost", PORT: String(PORT), LLM_PROVIDER: "anthropic", SCHEDULER_ENABLED: "false", EXECUTION_MODE: "local", CONCURRENCY: "1", MAX_REPAIR_ATTEMPTS: "0", VERIFY_FINDINGS: "false", SECRET_KEY: "agent-run-retry-ui-secret-0123456789" } as never));
    platform.llm = scripted;
    const insert = platform.repo.insertTest.bind(platform.repo);
    platform.repo.insertTest = ((args: Parameters<typeof insert>[0]) => {
        if (scriptsBroken) throw new Error("The test scripts could not be saved: the disk is full.");
        return insert(args);
    }) as typeof insert;
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "localhost" });
    worker = new Worker({ ...platform, makeLlm: () => scripted } as never, 100);
    worker.start();
    pid = platform.repo.createProject({ name: "Retry Store", platforms: ["web"], testingModes: ["agent"] }).id as string;
    platform.repo.createApplication(pid, SITE, {});
    expect((await api("PUT", `/api/projects/${pid}/testing-agents`, { agents: ["ux"] })).status).toBe(200);
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on("console", (m) => {
        if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(String(e)));
}, 120_000);

afterAll(async () => {
    await browser?.close();
    await worker?.stop();
    await server?.close();
    platform?.db.close();
    site.close();
    fs.rmSync(dir, { recursive: true, force: true });
}, 120_000);

describe("a UX run whose Create test scripts step failed", () => {
    it("while it is still finishing after the failed step, it says Running 60%, not Running 100%", async () => {
        // Production's shape (progress_json of the failed UX runs, 2026-11-29) while the run still analysed after its scripts failed.
        const other = platform.repo.createProject({ name: "Finishing Store", platforms: ["web"], testingModes: ["agent"] }).id as string;
        const app = platform.repo.createApplication(other, SITE, {});
        expect((await api("PUT", `/api/projects/${other}/testing-agents`, { agents: ["ux"] })).status).toBe(200);
        const j = await platform.repo.createJob(other, app, { ...DEFAULT_JOB_OPTIONS, agentId: "ux" });
        platform.repo.db.run("UPDATE generation_jobs SET status='GENERATING', progress_json=?, counters_json=? WHERE id=?", JSON.stringify({ discovery: "done", understanding: "done", planning: "done", generation: "failed", validation: "skipped" }), JSON.stringify({ ...JSON.parse(String(platform.repo.db.get<{ c: string }>("SELECT counters_json c FROM generation_jobs WHERE id=?", j.id)!.c)), pagesDiscovered: 3, journeysIdentified: 14 }), j.id);
        await visit(routes.project(other));
        await pwExpect(page.locator('.ws-card[data-agent="ux"] .badge')).toHaveText("Running 60%");
        await shot("1-card-running-60.png");
        await visit(routes.projectAgent(other, "ux"));
        await pwExpect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "60");
        await shot("2-agent-page-progress-60.png");
        // Then it ends failed, saying why, with the journeys that could not become test scripts (progress.journeys, lane S1's field).
        platform.repo.db.run("UPDATE generation_jobs SET progress_json=? WHERE id=?", JSON.stringify({ discovery: "done", understanding: "done", planning: "done", generation: "failed", validation: "skipped", journeys: { total: 14, failed: [{ scenarioId: "S-001", title: "Browse products", reason: "The product list did not load within 30 seconds." }, { scenarioId: "S-002", title: "Check out", reason: "The checkout needs a signed-in account, and no test account is saved." }] } }), j.id);
        platform.repo.setJobStatus(j.id, "FAILED", "No tests could be generated for this application");
        await visit(routes.projectAgentRun(other, "ux", j.id));
        const failed = page.getByTestId("run-failed");
        await pwExpect(failed.getByTestId("agent-failed-why")).toContainText("It stopped at Create test scripts.");
        await pwExpect(page.getByTestId("failed-journeys")).toContainText("2 of 14 user journeys could not become test scripts");
        await pwExpect(page.getByTestId("failed-journeys")).toContainText("Check out: The checkout needs a signed-in account");
        await pwExpect(failed.getByTestId("retry-run")).toBeVisible();
        await shot("3-failed-run-with-journeys.png");
    });

    it("its run page and Outcome say where it stopped, why, and what Retry keeps; Retry explores nothing again and completes", async () => {
        scriptsBroken = true;
        const s = await api("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "ux", useMemory: false, visionChecks: true });
        expect(s.status, JSON.stringify(s.body)).toBe(202);
        const first = await finished(s.body.jobId);
        scriptsBroken = false;
        expect(first.status).toBe("FAILED");

        await visit(routes.projectAgentRun(pid, "ux", first.jobId));
        const failed = page.getByTestId("run-failed");
        await pwExpect(failed.getByTestId("agent-failed-why")).toContainText("It stopped at Create test scripts.");
        await pwExpect(failed.getByTestId("agent-failed-why")).toContainText("The test scripts could not be saved: the disk is full.");
        await pwExpect(failed.getByTestId("retry-note")).toContainText("the pages it explored and the user journeys it found are reused, not explored again");
        await axe("failed run");
        await shot("4-failed-run-reason-and-retry.png");

        await visit(routes.projectAgent(pid, "ux"));
        await pwExpect(page.getByTestId("run-failed").getByText("The last run failed")).toBeVisible();
        await shot("5-outcome-last-run-failed.png");

        const reading = calls.reading;
        await page.getByTestId("run-failed").getByTestId("retry-run").click();
        await page.waitForURL((u) => /\/agents\/ux\/runs\/[\w-]+$/.test(u.hash) && !u.hash.endsWith(first.jobId));
        const retried = /runs\/([\w-]+)$/.exec(new URL(page.url()).hash)![1]!;
        await shot("6-retry-started.png");
        const j = await finished(retried);
        expect(["COMPLETED", "PARTIALLY_COMPLETED"], JSON.stringify(j)).toContain(j.status);
        const kinds = ((await api("GET", `/api/test-generation/${retried}/events`)).body as Array<{ kind: string }>).map((e) => e.kind);
        expect(kinds).toEqual(expect.arrayContaining(["exploration_resumed", "understanding_resumed"]));
        expect(kinds).not.toContain("page_visited");
        expect(calls.reading).toBe(reading);
        // The page that Retry opened follows the new run to its end without a reload: its status and its report are the new run's.
        await pwExpect(page.locator("h1 ~ * .badge, .badge").filter({ hasText: /^Done/ }).first()).toBeVisible({ timeout: 20_000 });
        await pwExpect(page.getByTestId("run-failed")).toHaveCount(0);
        await pwExpect(page.getByText("Run 2 (waiting to start")).toHaveCount(0);
        await shot("7a-retried-run-done-same-page.png");
        await visit(routes.projectAgentRun(pid, "ux", retried));
        await pwExpect(page.getByTestId("run-failed")).toHaveCount(0);
        await shot("7-retried-run-done.png");
        await visit(routes.projectAgent(pid, "ux", "runs"));
        await shot("8-runs-list.png");
        expect(consoleErrors).toEqual([]);
    }, 300_000);
});
