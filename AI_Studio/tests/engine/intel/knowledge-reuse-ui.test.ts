/**
 * Knowledge and reuse in a real browser against a real platform (PHASE_3_DESIGN.md §5, §9). Nothing runs and no AI is asked. The data
 * goes in through the real stores only: KnowledgeStore.recordCrawl for the shared page knowledge, repo.addEvent for each run's reuse
 * events, UsageStore.addUsage for its AI use, saveMemory for what the AI understood. Nothing in the routes or the fetches is mocked.
 *
 * - The Workspace's "Knowledge and reuse" section sits folded between the agents and how work moves. Its counts are the stored rows, it gives the
 *   status word, and it lists the pages with their reasons. "Look again next run" for one page, and for every page after a
 *   confirmation, marks the rows. A project viewer gets neither button. The two kinds of AI saving are shown in separate blocks, each
 *   with its own "Estimated" line. An empty project shows no section.
 * - Each agent's run page shows the "What the explorer knows" card with its own run's lines, and nothing from another agent's run.
 *   Each agent's Runs list shows the run's reuse line.
 * - axe in light and dark finds no violations, and at 375 px nothing scrolls sideways.
 *
 * Requires web/dist: node scripts/with-lock.mjs build -- node node_modules/vite/bin/vite.js build web
 *   then TAQWRIGHT_HOME=/nonexistent-taqwright node scripts/with-lock.mjs browser -- npx vitest run tests/engine/intel/knowledge-reuse-ui.test.ts
 * Screenshots: $SHOTS_DIR (when set). Port 6882.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import type { EngineEvent } from "../../../src/engine/context.js";
import { distillKnowledge } from "../../../src/engine/memory/distill.js";
import { accessControlOf } from "../../../src/platform/auth/access.js";
import { hashPassword } from "../../../src/platform/auth/password.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { KnowledgeStore } from "../../../src/platform/knowledge/store.js";
import { saveMemory } from "../../../src/platform/knowledge/memory-store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { UsageStore } from "../../../src/platform/ai/usage-store.js";
import { model, ORIGIN, page as pageModel } from "../../fixtures/knowledge-model.js";

const PORT = 6882;
const BASE = `http://localhost:${PORT}`;
const KEY = "knowledge-reuse-ui-key-5c1e9a";
const SHOTS = process.env.SHOTS_DIR;

let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let dataDir = "";
let browser: Browser;
let page: Page;
let projectId = "";
let emptyId = "";
let a11yJob = "";
let uxJob = "";
const consoleErrors: string[] = [];

const visited = (p: string, extra: Record<string, unknown> = {}): EngineEvent => ({ stage: "discovery", kind: "page_visited", message: `Visited ${p} (content, 0 forms, 1 controls)`, data: { url: `${ORIGIN}${p}`, status: 200, depth: 1, type: "content", ...extra } });
const A11Y_EVENTS: EngineEvent[] = [
    { stage: "discovery", kind: "pages_from_memory", message: "Started from 3 pages the last exploration knew", data: { pages: 3, gone: 0 } },
    visited("/", { reusedFrom: "2026-11-20T10:00:00.000Z" }),
    visited("/products", { reusedFrom: "2026-11-20T10:00:00.000Z" }),
    visited("/checkout"),
    { stage: "discovery", kind: "probes_reused", message: "reused: 2 pages unchanged since 2026-11-20.", data: { pages: 2, since: "2026-11-20T10:00:00.000Z", spotChecked: 0, expired: 0, changed: 1, paths: ["/", "/products"], changedPaths: ["/checkout"], actionsSkipped: 14 } },
    { stage: "discovery", kind: "knowledge_recorded", message: "Recorded what this run learned", data: { added: 0, validated: 2, changed: 1, gone: 0, signedIn: false } },
];
const UX_EVENTS: EngineEvent[] = [
    { stage: "discovery", kind: "knowledge_stale", message: "1 known page will be looked at again", data: { pages: 1, reasons: { refresh: 1, notSeen: 0, detector: 0, gone: 0, refused: 0 }, paths: ["/products"] } },
    visited("/"),
    visited("/products"),
    { stage: "discovery", kind: "knowledge_recorded", message: "Recorded what this run learned", data: { added: 1, validated: 2, changed: 0, gone: 0, signedIn: false } },
];

async function call(method: string, url: string, payload?: unknown) {
    const r = await server.inject({ method: method as never, url, payload: payload as never, headers: { "x-api-key": KEY, ...(payload !== undefined ? { "content-type": "application/json" } : {}) } });
    if (r.statusCode >= 300) throw new Error(`${method} ${url}: ${r.statusCode} ${r.body}`);
    return r.json();
}
/** The stored rows, by path (page_key is the page's normalised address). */
const rows = () => platform.db.all<{ page_key: string; stale_reason: string | null }>("SELECT page_key, stale_reason FROM page_knowledge WHERE project_id = ? ORDER BY page_key", projectId).map((r) => ({ path: new URL(r.page_key).pathname, stale_reason: r.stale_reason }));

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-knowledge-reuse-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, API_KEY: KEY, SECRET_KEY: "knowledge-reuse-ui-secret-0123456789", HOST: "127.0.0.1", PORT: String(PORT), WORKER_EMBEDDED: "false", SCHEDULER_ENABLED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    const { repo } = platform;

    const project = async (name: string) => {
        const id = repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
        repo.createApplication(id, `${ORIGIN}/`, { ...DEFAULT_JOB_OPTIONS });
        await call("PUT", `/api/projects/${id}/testing-agents`, { agents: ["accessibility", "ux"] });
        return id;
    };
    projectId = await project("Reuse shop");
    emptyId = await project("New shop");
    const app = repo.getLatestApplicationPublic(projectId)!.id as string;
    const job = async (agentId: string, events: EngineEvent[]) => {
        const j = await repo.createJob(projectId, app, { ...DEFAULT_JOB_OPTIONS, agentId: agentId as never });
        for (const e of events) repo.addEvent(j.id, e);
        repo.setJobStatus(j.id, "COMPLETED");
        return j.id as string;
    };
    a11yJob = await job("accessibility", A11Y_EVENTS);
    const knowledge = new KnowledgeStore(platform.sql);
    await knowledge.recordCrawl(projectId, model([pageModel("/"), pageModel("/products"), pageModel("/checkout")]), { jobId: a11yJob, access: "visitor", secrets: [] });
    uxJob = await job("ux", UX_EVENTS);
    saveMemory(platform.db, { projectId, jobId: a11yJob, knowledge: distillKnowledge(model([pageModel("/"), pageModel("/products"), pageModel("/checkout")]), { scenarios: [] }), changes: null });
    const usage = new UsageStore(platform.db);
    usage.setPrice("claude-haiku-4-5", { inputPerMTok: 1, outputPerMTok: 5, cachedInputPerMTok: 0.1, cacheWritePerMTok: 1.25 });
    usage.addUsage({ jobId: a11yJob, projectId, purpose: "understanding", model: "claude-haiku-4-5", at: new Date(), calls: 4, failedCalls: 0, inputTokens: 20_000, outputTokens: 2_000, images: 0, estimatedCalls: 0, cacheReadTokens: 12_000, cacheWriteTokens: 3_000, cachedCalls: 2, savedInputTokens: 5_000, savedOutputTokens: 500 });

    const users = accessControlOf(server).users;
    const olga = users.create({ email: "olga@example.com", name: "Olga Owner", role: "owner" });
    users.setPassword(olga.id, await hashPassword("olga's long password"));
    const vic = users.create({ email: "vic@example.com", name: "Vic Viewer", role: "editor" });
    users.setPassword(vic.id, await hashPassword("vic's long password"));
    const scope = accessControlOf(server).projects.store;
    scope.setMode(vic.id, "only");
    scope.addMember(projectId, vic.id, { role: "viewer", projectAdmin: false, source: "added", addedBy: "test" });

    browser = await chromium.launch();
    page = await signIn("olga@example.com", "olga's long password");
}, 120_000);

afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

async function signIn(email: string, password: string): Promise<Page> {
    const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    p.on("console", (m) => {
        if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text());
    });
    p.on("pageerror", (e) => consoleErrors.push(String(e)));
    await p.goto(BASE);
    await p.getByLabel("Email").fill(email);
    await p.getByLabel("Password").fill(password);
    await p.getByRole("button", { name: "Sign in" }).click();
    await pwExpect(p.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
    return p;
}
const shot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name), fullPage: true, animations: "disabled" });
};
/** No violations inside `selector`, in light and in dark (colours ease over 140 ms, so settle first). */
async function axeBoth(selector: string) {
    for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(400);
        const v = (await new AxeBuilder({ page }).include(selector).analyze()).violations.map((x) => `${scheme} ${x.id}: ${x.nodes.map((n) => n.target.join(" ")).join("; ")}`);
        expect(v).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: "light" });
}
const section = () => page.getByTestId("knowledge-reuse");
const openWorkspace = async (id = projectId) => {
    await page.goto("about:blank");
    await page.goto(`${BASE}/#/projects/${id}`);
    await pwExpect(page.getByTestId("workspace-flow")).toBeAttached({ timeout: 20_000 });
    // Both are folded; the knowledge only where the project has some.
    for (const s of await page.locator("summary", { hasText: /^(Knowledge and reuse|How work moves between agents)$/ }).all()) await s.click();
};

describe("the Workspace's Knowledge and reuse", () => {
    it("sits between Agents and the Flow card, and its counts are the stored rows", async () => {
        await openWorkspace();
        await pwExpect(section()).toBeVisible();
        const order = await page.locator('[data-testid="workspace-agents"], [data-testid="knowledge-reuse"], [data-testid="workspace-flow"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
        expect(order).toEqual(["workspace-agents", "knowledge-reuse", "workspace-flow"]);
        expect(rows().map((r) => r.path)).toEqual(["/", "/checkout", "/products"]);
        await pwExpect(section().getByText("Up to date")).toBeVisible();
        expect(await page.getByTestId("kr-sentence").innerText()).toMatch(/^3 pages on \d+ routes? are known; the AI understands 3; 3 have observations later runs reuse\.$/);
        expect(await section().locator(".metric").first().innerText()).toMatch(/^3\s+Pages known/);
        await pwExpect(page.getByTestId("kr-updated")).toContainText("Shared by everyone on this project");
        // Convert, not remove: the Flow's first item now points here.
        await pwExpect(page.getByTestId("workspace-flow")).toContainText("What it holds is under Knowledge and reuse above.");
    });

    it("says what each agent's latest run reused, linked to that run", async () => {
        await section().getByText("Reuse by agent").click();
        const by = page.getByTestId("kr-by-agent");
        await pwExpect(by.getByRole("link")).toHaveCount(2);
        const hrefs = await by.getByRole("link").evaluateAll((els) => els.map((e) => e.getAttribute("href")));
        expect(hrefs.sort()).toEqual([`#/projects/${projectId}/agents/accessibility/runs/${a11yJob}`, `#/projects/${projectId}/agents/ux/runs/${uxJob}`].sort());
    });

    it("keeps answers reused and the provider's prompt cache apart, each with its own estimate", async () => {
        const app = page.getByTestId("kr-app-level");
        const provider = page.getByTestId("kr-provider");
        await pwExpect(app).toContainText("AI calls avoided");
        await pwExpect(app).toContainText("5,500");
        await pwExpect(provider).toContainText("12,000 tokens");
        await pwExpect(provider).toContainText("3,000 tokens");
        // Never in one block: no prompt-cache tokens among the answers reused, no avoided calls in the provider's block.
        expect(await app.innerText()).not.toContain("12,000");
        expect(await provider.innerText()).not.toContain("AI calls avoided");
        // 5,000 × $1 + 500 × $5 per MTok; 12,000 × ($1 − $0.10) − 3,000 × ($1.25 − $1) per MTok.
        await pwExpect(page.getByTestId("kr-app-estimate")).toContainText("Estimated cost avoided: less than $0.01.");
        await pwExpect(page.getByTestId("kr-provider-estimate")).toContainText("Estimated provider-cache saving: $0.01.");
        expect(await app.getByText("How this is estimated").count()).toBe(1);
        expect(await provider.getByText("How this is estimated").count()).toBe(1);
    });

    it("looks again at one page on the next run, then at every page after a confirmation", async () => {
        await section().getByText(/^Pages \(3\)$/).click();
        const products = page.getByTestId("kr-page:/products");
        await products.getByRole("button", { name: "Look again next run at /products" }).click();
        await pwExpect(page.getByTestId("kr-refreshed")).toHaveText("/products will be looked at again on the next run.");
        await pwExpect(products).toContainText("Refresh asked");
        await pwExpect(section().getByText("1 page will be looked at again", { exact: true })).toBeVisible();
        const marked = rows();
        expect(marked.find((r) => r.path === "/products")!.stale_reason).toMatch(/^refresh asked on \d{4}-\d{2}-\d{2}$/);
        expect(marked.filter((r) => r.path !== "/products").every((r) => r.stale_reason === null)).toBe(true);
        await axeBoth('[data-testid="knowledge-reuse"]');
        await section().scrollIntoViewIfNeeded();
        await shot("knowledge-reuse-wide.png");

        await section().getByRole("button", { name: "Look at every page again on the next run" }).click();
        await pwExpect(section()).toContainText("Look at every page again on the next run? What is known stays until then.");
        await section().getByRole("button", { name: "Yes, look again" }).click();
        await pwExpect(page.getByTestId("kr-refreshed")).toContainText("will be looked at again on the next run.");
        expect(rows().every((r) => r.stale_reason?.startsWith("refresh asked on "))).toBe(true);
        await pwExpect(section().getByText("3 pages will be looked at again", { exact: true })).toBeVisible();
    });

    it("fits a 375 px screen with no sideways scrolling", async () => {
        await page.setViewportSize({ width: 375, height: 812 });
        await openWorkspace();
        await pwExpect(section()).toBeVisible();
        await section().getByText(/^Pages \(3\)$/).click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
        await axeBoth('[data-testid="knowledge-reuse"]');
        await section().scrollIntoViewIfNeeded();
        await shot("knowledge-reuse-phone.png");
        await page.setViewportSize({ width: 1280, height: 900 });
    });

    it("shows no section on a project that knows nothing yet", async () => {
        await openWorkspace(emptyId);
        await page.waitForTimeout(500);
        await pwExpect(section()).toHaveCount(0);
        await pwExpect(page.getByTestId("workspace-flow")).not.toContainText("Knowledge and reuse above");
    });

    it("a project viewer sees the knowledge but gets no refresh control", async () => {
        const vic = await signIn("vic@example.com", "vic's long password");
        await vic.goto(`${BASE}/#/projects/${projectId}`);
        await vic.locator("summary", { hasText: /^Knowledge and reuse$/ }).click({ timeout: 20_000 });
        const s = vic.getByTestId("knowledge-reuse");
        await pwExpect(s).toBeVisible({ timeout: 20_000 });
        await s.getByText(/^Pages \(3\)$/).click();
        await pwExpect(vic.getByTestId("kr-page:/")).toBeVisible();
        expect(await s.getByRole("button", { name: /Look again next run|Look at every page again/ }).count()).toBe(0);
        await vic.context().close();
    });
});

describe("each agent's run page and Runs list", () => {
    const card = () => page.getByTestId("explorer-knowledge");
    const reusedPanel = async (agent: string, jobId: string) => {
        await page.goto("about:blank");
        await page.goto(`${BASE}/#/projects/${projectId}/agents/${agent}/runs/${jobId}`);
        await pwExpect(card()).toBeVisible({ timeout: 20_000 });
        await card().getByTestId("xk-tab-reused").click();
        return card().getByTestId("xk-panel-reused");
    };

    it("the Accessibility run says what it reused, what changed and what ran fresh: its own run only", async () => {
        const panel = await reusedPanel("accessibility", a11yJob);
        const lines = page.getByTestId("xk-reuse-lines");
        await pwExpect(lines).toContainText("Reused previously discovered navigation: started from 3 known pages.");
        await pwExpect(lines).toContainText("Looked at /checkout again because its structure changed.");
        await pwExpect(lines).toContainText("Every accessibility check ran fresh on this run.");
        await pwExpect(lines).not.toContainText("Health checks and the screen review ran fresh.");
        await pwExpect(lines).not.toContainText("someone asked for a refresh");
        await pwExpect(panel.getByTestId("xk-this-run")).toContainText("2 of 3");
        await pwExpect(panel.getByTestId("xk-savings")).toContainText("AI calls avoided");
        await card().getByTestId("xk-tab-map").click();
        await card().getByTestId("xk-other-pages").locator("summary").click();
        await pwExpect(card().getByTestId("xk-page:/checkout").getByTestId("xk-changed")).toHaveText("Changed");
        await axeBoth('[data-testid="explorer-knowledge"]');
        await card().scrollIntoViewIfNeeded();
        await shot("run-knowledge-accessibility.png");
    });

    it("the UX run of the same project shows its own lines", async () => {
        await reusedPanel("ux", uxJob);
        const lines = page.getByTestId("xk-reuse-lines");
        await pwExpect(lines).toContainText("Looked at 1 page again because someone asked for a refresh.");
        await pwExpect(lines).toContainText("Health checks and the screen review ran fresh.");
        await pwExpect(lines).not.toContainText("/checkout");
        await pwExpect(lines).not.toContainText("Every accessibility check ran fresh");
    });

    it("the run card fits 375 px", async () => {
        await page.setViewportSize({ width: 375, height: 812 });
        await reusedPanel("accessibility", a11yJob);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
        await axeBoth('[data-testid="explorer-knowledge"]');
        await page.setViewportSize({ width: 1280, height: 900 });
    });

    it("each agent's Runs list says what its run reused, in one line", async () => {
        await page.goto(`${BASE}/#/projects/${projectId}/agents/accessibility?tab=runs`);
        const line = page.getByTestId("agent-runs").getByTestId("run-reuse-line");
        await pwExpect(line).toHaveCount(1);
        await pwExpect(line).toContainText(/Reused 2 of 3 pages/);
        expect(consoleErrors).toEqual([]);
    });
});
