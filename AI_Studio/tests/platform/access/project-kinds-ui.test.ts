/**
 * The two kinds of project in a real browser (round 38): an AI agent project, a code project and a mixed one (made with both
 * testing modes before a project had one). Each one's tabs and their order, the projects list row (the kind's labelled tile, shown
 * once: no second type chip; the platform, the agent tiles with "+N", a code row's status; every column lined up from row to row),
 * the legend under the list, the project header above the tabs with the same tags (the agents named),
 * the code dashboard's empty state with nothing about exploring, and an old Agent runs link that still opens.
 *
 * The platform underneath is real (seeded through the repo and the HTTP API). Port 7801.
 * Requires web/dist (build inside the browser lock):
 *   node scripts/with-lock.mjs browser -- node node_modules/vite/bin/vite.js build web
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/access/project-kinds-ui.test.ts
 * Set KINDS_SHOTS=<folder> to also write screenshots.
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
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { routes } from "../../../web/src/lib/router.js";
import { addTest, seedRun, type Seed } from "../../fixtures/dashboard-seed.js";

const PORT = 7801;
const BASE = `http://127.0.0.1:${PORT}`;

let dataDir = "";
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let browser: Browser;
let page: Page;
let agent = "";
/** An agent project with no agents chosen (older ones, the CLI, MCP): it keeps the Dashboard and the Runs tab (Agent Workspace W1). */
let legacy = "";
let code = "";
let ran = "";
let mixed = "";
/** A code project whose first scripts are being written (a job is queued, no scripts yet). */
let writing = "";
let writingJob = "";
const consoleErrors: string[] = [];

const api = async (method: string, url: string, payload?: unknown) => {
    const res = await fetch(`${BASE}${url}`, { method, headers: { "content-type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: res.status, body: await res.json().catch(() => null) };
};

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the UI first (see the header of this file)");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-project-kinds-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "test-secret-key-0123456789", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });

    const repo = platform.repo;
    agent = repo.createProject({ name: "Kestrel agents", platforms: ["web"], testingModes: ["agent"] }).id as string;
    repo.createApplication(agent, "http://127.0.0.1:7809", {});
    // Four agents: three tiles and "+1".
    expect((await api("PUT", `/api/projects/${agent}/testing-agents`, { agents: ["api", "accessibility", "security", "ux"] })).status).toBe(200);
    legacy = repo.createProject({ name: "Heron agents", platforms: ["web"], testingModes: ["agent"] }).id as string;
    repo.createApplication(legacy, "http://127.0.0.1:7805", {});
    code = repo.createProject({ name: "Lynx code", platforms: ["android"], testingModes: ["code"] }).id as string;
    // A code project with test scripts and a run: its row shows the result, never "Not explored yet".
    ran = repo.createProject({ name: "Marten code", platforms: ["web"], testingModes: ["code"] }).id as string;
    const seed: Seed = { projectId: ran, appId: repo.createApplication(ran, "http://127.0.0.1:7808", {}), tests: new Map(), scripts: new Map() };
    for (const k of ["alpha", "beta"]) addTest(platform, seed, k);
    await seedRun(platform, seed, { alpha: "pass", beta: "fail" }, { daysAgo: 1 });
    writing = repo.createProject({ name: "Pika code", platforms: ["web"], testingModes: ["code"] }).id as string;
    writingJob = (await repo.createJob(writing, repo.createApplication(writing, "http://127.0.0.1:7806", {}), { ...DEFAULT_JOB_OPTIONS, mode: "plain" })).id as string;
    mixed = repo.createProject({ name: "Newt mixed", platforms: ["ios"], testingModes: ["agent", "code"] }).id as string;
    // The widest row: an agent project with agent tiles, tests and a run. Its name must still show in full.
    const osprey = repo.createProject({ name: "Osprey agents", platforms: ["web"], testingModes: ["agent"] }).id as string;
    const wide: Seed = { projectId: osprey, appId: repo.createApplication(osprey, "http://127.0.0.1:7807", {}), tests: new Map(), scripts: new Map() };
    for (const k of ["one", "two", "three"]) addTest(platform, wide, k);
    await seedRun(platform, wide, { one: "pass", two: "pass", three: "fail" }, { daysAgo: 2 });
    expect((await api("PUT", `/api/projects/${osprey}/testing-agents`, { agents: ["api", "accessibility", "security", "ux", "performance"] })).status).toBe(200);

    browser = await chromium.launch();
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

const shots = process.env.KINDS_SHOTS;
async function shot(name: string) {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
}
async function visit(hash: string) {
    await page.goto("about:blank");
    await page.goto(`${BASE}/${hash}`);
    await pwExpect(page.locator("h1").first()).toBeVisible();
}
const tabs = () => page.getByRole("navigation", { name: "Project sections", exact: true });
const tabNames = async () => {
    await pwExpect(tabs().locator("a.tab").first()).toBeVisible();
    return (await tabs().locator("a.tab").allTextContents()).map((t) => t.replace(/\d+$/, "").trim());
};
const row = (name: string) => page.locator("a.list-row", { hasText: name });
async function axe() {
    const r = await new AxeBuilder({ page }).analyze();
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

const AGENT_TABS = ["Dashboard", "Runs", "Requirements", "Settings"];
/** An agent project with its agents chosen lands on the Workspace; each agent's runs are on its own page (Agent Workspace D2). */
const WORKSPACE_TABS = ["Workspace", "Requirements", "Settings"];
const CODE_TABS = ["Dashboard", "Requirements", "Test cases", "Test scripts", "Test suites", "Runs", "Settings"];

describe("the projects list shows each project's kind", () => {
    it("an agent row: the robot tile named Agent project (the kind once, no chip), the platform, three agent tiles and +1 naming the rest", async () => {
        await visit(routes.home);
        const r = row("Kestrel agents");
        await pwExpect(r.locator(".pk-tile")).toHaveAttribute("data-kind", "agent");
        await pwExpect(r.getByRole("img", { name: "Agent project" })).toBeVisible();
        await pwExpect(r.getByTestId("kind-chips")).toHaveCount(0);
        await pwExpect(r.getByTestId("project-tags")).not.toContainText("Agent");
        await r.locator(".pk-tile").hover();
        await pwExpect(page.locator(".tt.is-open").filter({ hasText: "Tested by AI agents" })).toBeVisible();
        await pwExpect(r.locator(".pk-platform")).toHaveAttribute("data-platform", "web");
        await pwExpect(r.locator(".pk-platform")).toHaveText("Web");
        const tiles = r.getByTestId("row-agents");
        await pwExpect(tiles.locator(".pk-agent")).toHaveCount(3);
        expect(await tiles.locator(".pk-agent").evaluateAll((els) => els.map((e) => e.getAttribute("data-agent")))).toEqual(["api", "accessibility", "security"]);
        await pwExpect(r.getByTestId("row-agents-more")).toContainText("+1");
        await pwExpect(r.getByTestId("row-agents-more")).toContainText("and 1 more: UX");
        await r.getByTestId("row-agents-more").hover();
        await pwExpect(page.locator(".tt.is-open").filter({ hasText: "UX" })).toBeVisible();
        await pwExpect(r).toContainText("Not explored yet");
        // No folder icon is left on any row: every lead tile is a kind.
        await pwExpect(page.locator("a.list-row .lead")).toHaveCount(0);
    });

    it("a code row: the code tile and chip, the platform, no agents, and what its test scripts have instead of exploring", async () => {
        const empty = row("Lynx code");
        await pwExpect(empty.locator(".pk-tile")).toHaveAttribute("data-kind", "code");
        await pwExpect(empty.getByRole("img", { name: "Code project" })).toBeVisible();
        await pwExpect(empty.getByTestId("kind-chips")).toHaveCount(0);
        await pwExpect(empty.locator(".pk-platform")).toHaveText("Android");
        await pwExpect(empty.getByTestId("row-agents")).toHaveCount(0);
        await pwExpect(empty).toContainText("No test scripts yet");
        await pwExpect(empty).not.toContainText("Not explored yet");
        const withTests = row("Marten code");
        await pwExpect(withTests).toContainText("1 of 2 tests passing");
        await pwExpect(withTests.locator(".badge").last()).not.toHaveText(/Not explored yet|No test scripts yet/);
        await pwExpect(withTests.getByTestId("row-agents")).toHaveCount(0);
    });

    it("a mixed row's tile is named Agent and code project, with a tip saying how to choose one", async () => {
        const r = row("Newt mixed");
        await pwExpect(r.locator(".pk-tile")).toHaveAttribute("data-kind", "mixed");
        await pwExpect(r.getByRole("img", { name: "Agent and code project" })).toBeVisible();
        await pwExpect(r.getByTestId("kind-chips")).toHaveCount(0);
        await pwExpect(r.locator(".pk-platform")).toHaveText("iOS");
        await r.locator(".pk-tile").hover();
        await pwExpect(page.locator(".tt.is-open").filter({ hasText: "Choose one in Settings → General" })).toBeVisible();
    });

    it("the legend under the list names the project types, the platforms and every agent AI Studio has (not Chatbot, which it does not have yet)", async () => {
        const legend = page.getByRole("region", { name: "What the icons mean" });
        await pwExpect(legend.getByRole("heading")).toHaveText(["Project type", "Platforms", "Agents"]);
        await pwExpect(legend).toContainText("Agent");
        await pwExpect(legend).toContainText("Code");
        for (const w of ["Web", "Android", "iOS", "API", "Accessibility", "Security", "Responsive UI", "UX", "Performance", "Localization", "Test Case Generation"]) await pwExpect(legend).toContainText(w);
        await pwExpect(legend).not.toContainText("Chatbot");
        await pwExpect(legend.locator(".ta-avatar")).toHaveCount(8);
        // On a laptop no project's name is cut short, even on the widest row (agents, a ribbon and a status).
        await pwExpect(row("Osprey agents").getByTestId("row-agents-more")).toContainText("+2");
        await pwExpect(row("Osprey agents")).toContainText("2 of 3 tests passing");
        const cut = await page.locator("a.list-row .title").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
        expect(cut).toEqual([]);
        await shot("list-1280");
    });

    it("every column lines up from row to row: the tags start, the ribbon starts and the status ends at the same place, and every tag is one height", async () => {
        for (const width of [1280, 1920]) {
            await page.setViewportSize({ width, height: 900 });
            await visit(routes.home);
            await pwExpect(row("Osprey agents").getByTestId("row-agents-more")).toBeVisible();
            const cols = await page.locator("a.list-row").evaluateAll((rows) =>
                rows.map((r) => {
                    const box = (sel: string) => r.querySelector(sel)?.getBoundingClientRect();
                    return { tags: Math.round(box(".pk-facts")!.left), ribbon: Math.round(box(".pk-ribbon")!.left), status: Math.round(box(".tail")!.right) };
                }),
            );
            for (const k of ["tags", "ribbon", "status"] as const) expect(new Set(cols.map((c) => c[k])).size, `${k} at ${width}`).toBe(1);
            const heights = await page.locator('a.list-row [data-testid="project-tags"]').evaluateAll((tags) =>
                tags.flatMap((t) => Array.from(t.querySelectorAll(".pk-platform, .pk-agent, .pk-more")).map((e) => Math.round(e.getBoundingClientRect().height))),
            );
            expect(new Set(heights), String(width)).toEqual(new Set([28]));
            await shot(`list-${width}-aligned`);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        await axe();
    });

    it("on a phone the rows do not overflow and the agent tiles are dropped first", async () => {
        await page.setViewportSize({ width: 375, height: 800 });
        try {
            await visit(routes.home);
            await pwExpect(row("Kestrel agents")).toBeVisible();
            await pwExpect(row("Kestrel agents").getByTestId("row-agents")).toBeHidden();
            await pwExpect(row("Kestrel agents").locator(".pk-platform-word")).toBeHidden();
            expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
            await shot("list-375");
        } finally {
            await page.setViewportSize({ width: 1280, height: 900 });
        }
    });
});

describe("the tabs follow the project's kind", () => {
    it("an agent project with no agents chosen has Dashboard, Runs, Requirements, Settings, on every place", async () => {
        for (const h of [routes.project(legacy), routes.runs(legacy), routes.requirements(legacy), routes.projectSettings(legacy)]) {
            await visit(h);
            expect(await tabNames(), h).toEqual(AGENT_TABS);
            await pwExpect(tabs().locator('[aria-current="page"]')).toHaveCount(1);
        }
    });

    it("an agent project with its agents chosen has Workspace, Requirements, Settings, on every place; its old Runs address opens the Workspace", async () => {
        for (const h of [routes.project(agent), routes.requirements(agent), routes.projectSettings(agent)]) {
            await visit(h);
            expect(await tabNames(), h).toEqual(WORKSPACE_TABS);
            await pwExpect(tabs().locator('[aria-current="page"]')).toHaveCount(1);
        }
        // W3 review M4: each agent's runs are on its own page, so the old Runs address opens the Workspace.
        await visit(routes.runs(agent));
        await page.waitForURL((u) => u.hash === routes.project(agent));
        expect(await tabNames()).toEqual(WORKSPACE_TABS);
        await pwExpect(tabs().locator('[aria-current="page"]')).toHaveText("Workspace");
    });

    it("a code project and a mixed project have Dashboard, Requirements, Test cases, Test scripts (count), Test suites, Runs, Settings", async () => {
        for (const id of [code, ran, mixed]) {
            for (const h of [routes.project(id), routes.scripts(id), routes.suites(id)]) {
                await visit(h);
                expect(await tabNames(), h).toEqual(CODE_TABS);
            }
        }
        await visit(routes.suites(ran));
        await pwExpect(tabs().getByRole("link", { name: /^Test scripts/ }).locator(".count")).toHaveText("2");
    });

    it("no project has an Agent runs tab, and an old Agent runs link still opens with no tab highlighted", async () => {
        for (const id of [agent, legacy, code, mixed]) {
            await visit(routes.project(id));
            await pwExpect(tabs().locator("a.tab").first()).toBeVisible();
            await pwExpect(tabs().getByRole("link", { name: "Agent runs" })).toHaveCount(0);
        }
        for (const [id, want] of [[agent, WORKSPACE_TABS], [legacy, AGENT_TABS]] as const) {
            await visit(routes.agentRuns(id));
            await pwExpect(page.getByRole("heading", { name: "Agent runs", level: 2 })).toBeVisible();
            expect(await tabNames()).toEqual(want);
            await pwExpect(tabs().locator('[aria-current="page"]')).toHaveCount(0);
        }
        // So does a place an agent project has no tab for.
        await visit(routes.scripts(agent));
        await pwExpect(page.getByRole("heading", { name: "Test scripts", level: 2 })).toBeVisible();
        await pwExpect(tabs().locator('[aria-current="page"]')).toHaveCount(0);
    });

    it("Settings has a Mobile app tab only for a project that tests a phone app", async () => {
        const settingsTabs = () => page.getByRole("navigation", { name: "Settings sections" }).locator("a.subtab");
        for (const [id, phone] of [[agent, false], [ran, false], [code, true], [mixed, true]] as const) {
            await visit(routes.projectSettings(id, "mobile"));
            const want = ["General", "Members", "Sign-in", "Environments", "Test data", "Connections", ...(phone ? ["Mobile app"] : [])];
            await pwExpect(settingsTabs()).toHaveText(want);
            // An old Mobile app link on a web project opens General instead.
            await pwExpect(page.getByRole("navigation", { name: "Settings sections" }).locator('[aria-current="page"]')).toHaveText(phone ? "Mobile app" : "General");
        }
        // On a phone project Mobile app is a titled row with a summary and Change; the form opens on request.
        await visit(routes.projectSettings(code, "mobile"));
        const row = page.getByTestId("setting-mobile");
        await pwExpect(row.getByRole("heading", { name: "Mobile app", exact: true })).toBeVisible();
        await pwExpect(row.locator(".setting-text .t-secondary")).not.toHaveText("");
        await pwExpect(row.locator(".setting-body")).toHaveCount(0);
        await row.getByRole("button", { name: "Change mobile app", exact: true }).click();
        await pwExpect(row.locator(".setting-body")).toBeVisible();
    });

    it("a code project never explores: no Explore with AI in Mobile app, and Runs → All runs is every run of tests", async () => {
        const runsHint = async (id: string) => {
            await visit(routes.runs(id));
            const all = page.getByRole("navigation", { name: "Runs sections" }).getByRole("link", { name: "All runs", exact: true });
            await pwExpect(all).toBeVisible();
            // The hint is the link's description (components/Tooltip.tsx); it settles once the project has loaded.
            return all.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? "");
        };
        for (const [id, explores] of [[code, false], [mixed, true]] as const) {
            await visit(routes.projectSettings(id, "mobile"));
            const row = page.getByTestId("setting-mobile");
            await pwExpect(row.getByRole("button", { name: "Change mobile app", exact: true })).toBeVisible();
            await pwExpect(row.getByRole("button", { name: "Explore with AI", exact: true })).toHaveCount(explores ? 1 : 0);
            await pwExpect.poll(() => runsHint(id)).toBe(explores ? "Every exploration and every run of tests" : "Every run of tests");
        }
        await pwExpect.poll(() => runsHint(ran)).toBe("Every run of tests");
        // An agent project with its agents chosen has no Runs place (W3 review M4); one with no choice saved keeps it.
        await pwExpect.poll(() => runsHint(legacy)).toBe("Every exploration and every run of tests");
    });

    it("device farms run Android only: an iOS project's Mobile app has no Device farm part, an Android project's has", async () => {
        for (const [id, farm] of [[code, 1], [mixed, 0]] as const) {
            await visit(routes.projectSettings(id, "mobile"));
            const row = page.getByTestId("setting-mobile");
            await row.getByRole("button", { name: "Change mobile app", exact: true }).click();
            await pwExpect(row.locator(".setting-body")).toBeVisible();
            await page.waitForLoadState("networkidle");
            await pwExpect(row.getByTestId("device-farm")).toHaveCount(farm);
        }
    });
});

describe("the project header sits above the tabs on every place", () => {
    it("the kind's tile beside the name as the one h1, the project's tags without a second type chip; the place's title is an h2 under the tab bar", async () => {
        for (const [id, kind, label, platform] of [[agent, "agent", "Agent project", "Web"], [code, "code", "Code project", "Android"], [mixed, "mixed", "Agent and code project", "iOS"]] as const) {
            // An agent project with the Workspace has no Runs place (its old address opens the Workspace).
            for (const [h, title] of [[routes.requirements(id), "Requirements"], ...(kind === "agent" ? [] : ([[routes.runs(id), "Runs"]] as const)), [routes.projectSettings(id), "Settings"]] as const) {
                await visit(h);
                const head = page.getByTestId("project-head");
                await pwExpect(head).toHaveAttribute("data-kind", kind);
                await pwExpect(page.locator("h1")).toHaveCount(1);
                await pwExpect(head.locator("h1")).not.toHaveText("…");
                await pwExpect(head.getByRole("img", { name: label })).toBeVisible();
                await pwExpect(head.getByTestId("kind-chips")).toHaveCount(0);
                await pwExpect(head.getByTestId("project-tags").locator(".pk-platform")).toHaveText(platform);
                await pwExpect(page.getByTestId("place-head").locator("h2")).toHaveText(title);
                // Header, then the tab bar, then the place's title.
                const order = await page.evaluate(() => {
                    const at = (sel: string) => document.querySelector(sel);
                    const before = (a: Element | null, b: Element | null) => Boolean(a && b && a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
                    return before(at('[data-testid="project-head"]'), at("nav.tabs")) && before(at("nav.tabs"), at('[data-testid="place-head"]'));
                });
                expect(order, h).toBe(true);
            }
        }
        // The header names every one of the project's agents, with no "+N" (the list row shows three and "+1").
        await visit(routes.project(agent));
        const agents = page.getByTestId("project-head").getByRole("list", { name: "Testing agents" });
        await pwExpect(agents.getByRole("listitem")).toHaveText(["API", "Accessibility", "Security", "UX"]);
        await pwExpect(page.getByTestId("project-head").getByTestId("row-agents-more")).toHaveCount(0);
        await shot("head-agent-1280");
        // On a phone the tags wrap under the name: no sideways scrolling.
        await page.setViewportSize({ width: 375, height: 800 });
        try {
            await visit(routes.project(agent));
            await pwExpect(agents.getByRole("listitem")).toHaveCount(4);
            expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
            await shot("head-agent-375");
        } finally {
            await page.setViewportSize({ width: 1280, height: 900 });
        }
        await visit(routes.project(code));
        await pwExpect(page.getByTestId("project-head").getByTestId("row-agents")).toHaveCount(0);
        await visit(routes.requirements(agent));
        await pwExpect(page.locator("h1")).toHaveText("Kestrel agents");
        await pwExpect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Kestrel agents");
        await pwExpect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Requirements");
    });
});

describe("the dashboard follows the project's kind", () => {
    it("an agent project with its agents chosen opens on the Workspace: its agents under Not run yet, each with Run, and no button in the header", async () => {
        await visit(routes.project(agent));
        const head = page.getByTestId("project-head");
        await pwExpect(head.locator("h1")).toHaveText("Kestrel agents");
        const ws = page.getByTestId("workspace");
        await pwExpect(ws.locator(".ws-card")).toHaveCount(4);
        for (const id of ["api", "accessibility", "security", "ux"]) {
            const card = ws.locator(`.ws-card[data-agent="${id}"]`);
            await pwExpect(card.getByRole("link", { name: "Run" })).toHaveAttribute("href", routes.newProject({ project: agent, agent: id }));
            await pwExpect(card.locator("h3 a")).toHaveAttribute("href", routes.projectAgent(agent, id));
        }
        await pwExpect(ws.getByTestId("workspace-agents").getByRole("heading", { level: 2 })).toHaveText(["Not run yet (4)"]);
        await pwExpect(head.getByRole("link", { name: /Explore again|Start exploring|Run/ })).toHaveCount(0);
        await pwExpect(page.getByRole("heading", { name: "Not explored yet" })).toHaveCount(0);
        await shot("workspace-agent-1280");
    });

    it("an agent project with no agents chosen offers exploring: Not explored yet with Start exploring, and no second button in the header", async () => {
        await visit(routes.project(legacy));
        const head = page.getByTestId("project-head");
        await pwExpect(head.locator("h1")).toHaveText("Heron agents");
        await pwExpect(page.getByRole("heading", { name: "Not explored yet" })).toBeVisible();
        await pwExpect(head.getByRole("link", { name: /Explore again|Start exploring/ })).toHaveCount(0);
        await pwExpect(page.getByRole("link", { name: "Start exploring" })).toBeVisible();
        await shot("dashboard-agent-1280");
    });

    it("a code project with no test scripts: Set up your code-based tests, Add test scripts opens Test scripts, nothing about exploring", async () => {
        await visit(routes.project(code));
        const empty = page.getByTestId("code-empty");
        await pwExpect(empty.getByRole("heading", { name: "Set up your code-based tests" })).toBeVisible();
        await pwExpect(empty).toContainText("Add your test scripts, configure the runner and start a test run.");
        await pwExpect(empty.getByRole("link", { name: "Add test scripts" })).toHaveAttribute("href", routes.scripts(code));
        await pwExpect(page.getByTestId("project-head")).toContainText("No application yet");
        const text = (await page.locator(".content").textContent()) ?? "";
        expect(text).not.toMatch(/Explore again|Not explored yet|Start exploring/);
        await shot("dashboard-code-1280");
        await axe();
        await empty.getByRole("link", { name: "Add test scripts" }).click();
        await pwExpect(page.getByRole("heading", { name: "Test scripts", level: 2 })).toBeVisible();
        await pwExpect(tabs().locator('[aria-current="page"]')).toHaveText(/^Test scripts/);
        await shot("place-code-scripts-1280");
    });

    it("a code project with test scripts shows its results and View tests, still with nothing about exploring", async () => {
        await visit(routes.project(ran));
        await pwExpect(page.getByRole("link", { name: "View tests" })).toBeVisible();
        await pwExpect(page.getByText("Last run", { exact: true })).toBeVisible();
        await pwExpect(page.getByTestId("code-empty")).toHaveCount(0);
        const text = (await page.locator(".content").textContent()) ?? "";
        expect(text).not.toMatch(/Explore again|Not explored yet|Start exploring|Last explored/);
    });

    it("a code project's Test scripts never say it is exploring: the empty list points to Test cases, the creating state to its run", async () => {
        await visit(routes.scripts(code));
        const empty = page.locator(".empty");
        await pwExpect(empty).toContainText("No test scripts yet");
        await pwExpect(empty).toContainText("on Test cases");
        await pwExpect(page.getByRole("link", { name: "Start exploring" })).toHaveCount(0);

        await visit(routes.scripts(writing));
        await pwExpect(page.getByText("Your test scripts are on their way")).toBeVisible();
        await pwExpect(page.getByText("Your test scripts are being written.", { exact: false })).toBeVisible();
        const creating = page.locator(".callout", { hasText: "Test scripts are being written" });
        await pwExpect(creating.getByRole("link", { name: "View progress" })).toHaveAttribute("href", routes.run(writing, writingJob));
        expect((await page.locator(".content").textContent()) ?? "").not.toMatch(/exploring/i);
        await axe();
    });

    it("a mixed project keeps exploring as before", async () => {
        await visit(routes.project(mixed));
        await pwExpect(page.getByRole("heading", { name: "Not explored yet" })).toBeVisible();
        await pwExpect(page.getByRole("link", { name: "Start exploring" })).toBeVisible();
    });

    it("logged no errors in the browser console", () => {
        expect(consoleErrors).toEqual([]);
    });
});
