/**
 * Round 53, "How much to explore" in a real browser against a real platform (port 9200): project Settings saves the level, the Explore
 * page starts from it with "Explore every page again" off, and what the person picks reaches the queued job. Light-mode accessibility of
 * both places. Beside it, the project's "Explore by objectives" switch (owner, 2026-11-21): on when never saved, an owner turns it off,
 * a refused save shows the server's sentence, and a viewer sees it but cannot change it. Requires `web/dist` (vite build). No worker
 * runs the job; no network beyond 127.0.0.1.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { accessControlOf } from "../../../src/platform/auth/access.js";
import { hashPassword } from "../../../src/platform/auth/password.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { startHeartbeat } from "../../../src/platform/ops/heartbeat.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { agentInputsStoreOf } from "../../../src/platform/testing-agents/inputs-routes.js";
import { buildServer } from "../../../src/platform/server.js";

const PORT = 9200;
const BASE = `http://127.0.0.1:${PORT}`;
const SITE = "https://shop.example/";
let browser: Browser;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let stopBeat: (() => void) | undefined;
let dataDir = "";
let shop = "";

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the web UI first");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-levels-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, API_KEY: "levels-ui-key-7b20", HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    stopBeat = startHeartbeat(platform.db);
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    shop = platform.repo.createProject({ name: "Level shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
    platform.repo.createApplication(shop, SITE, { ...DEFAULT_JOB_OPTIONS });
    const users = accessControlOf(server).users;
    const owner = users.create({ email: "owner@example.com", name: "Project Owner", role: "owner" });
    users.setPassword(owner.id, await hashPassword("the owner's long password"));
    // Vic may work on the platform but only views this project.
    const vic = users.create({ email: "vic@example.com", name: "Vic Viewer", role: "editor" });
    users.setPassword(vic.id, await hashPassword("vic's long password"));
    const scope = accessControlOf(server).projects.store;
    scope.setMode(vic.id, "only");
    scope.addMember(shop, vic.id, { role: "viewer", projectAdmin: false, source: "added", addedBy: "test" });
    browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
    stopBeat?.();
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const axeClean = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);

describe("how much to explore", () => {
    let page: Page;
    it("project Settings saves the level", async () => {
        page = await (await browser.newContext()).newPage();
        await page.goto(BASE);
        await page.getByLabel("Email").fill("owner@example.com");
        await page.getByLabel("Password").fill("the owner's long password");
        await page.getByRole("button", { name: "Sign in" }).click();
        await pwExpect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
        await page.goto(`${BASE}/#/projects/${shop}/settings`);
        const card = page.getByTestId("explore-level-setting");
        // Unchanged outside Test Case Generation projects (F3 M2): Deep and Everything still say the AI screen review.
        await pwExpect(card).toContainText("Uses more AI and takes longer. Includes the AI screen review when your model can read images");
        await pwExpect(card.getByRole("radio", { name: /Thorough/ })).toBeChecked();
        await pwExpect(card).toContainText("Up to 60 pages, 4 clicks deep, about 50 tests from the AI.");
        await pwExpect(card).toContainText("Up to 120 pages, 5 clicks deep, about 100 tests from the AI. Uses more AI and takes longer.");
        await card.getByRole("radio", { name: /Deep/ }).check();
        await card.getByRole("button", { name: "Save" }).click();
        await pwExpect(card).toContainText("Later explorations and schedules explore at Deep.");
        expect(platform.repo.getApplication(String(platform.repo.getLatestApplicationPublic(shop)!.id))!.config).toMatchObject({ level: "deep", maxPages: 120 });
        expect(await axeClean(page)).toEqual([]);
    });

    it("a project that tests only a phone app has no level in Settings: phone explorations have their own “How thorough”", async () => {
        const phone = platform.repo.createProject({ name: "Level phone app", platforms: ["android"], testingModes: ["agent"] }).id as string;
        await page.goto(`${BASE}/#/projects/${phone}/settings`);
        await pwExpect(page.getByRole("heading", { name: "Project details" })).toBeVisible();
        // Everything the tab asks for has answered (the card renders nothing only while the project loads, or for a phone project).
        await page.waitForLoadState("networkidle");
        await pwExpect(page.getByTestId("explore-level-setting")).toHaveCount(0);
        // The web project still has it.
        await page.goto(`${BASE}/#/projects/${shop}/settings`);
        await pwExpect(page.getByTestId("explore-level-setting")).toBeVisible();
    });

    it("a code project has no level in Settings (it never explores); a project tested by both the AI agent and code keeps it", async () => {
        const code = platform.repo.createProject({ name: "Level code", platforms: ["web"], testingModes: ["code"] }).id as string;
        platform.repo.createApplication(code, SITE, { ...DEFAULT_JOB_OPTIONS });
        const both = platform.repo.createProject({ name: "Level both", platforms: ["web"], testingModes: ["agent", "code"] }).id as string;
        platform.repo.createApplication(both, SITE, { ...DEFAULT_JOB_OPTIONS });
        await page.goto(`${BASE}/#/projects/${code}/settings`);
        await pwExpect(page.getByRole("heading", { name: "Project details" })).toBeVisible();
        await pwExpect(page.getByTestId("notes-card")).toBeVisible();
        await page.waitForLoadState("networkidle");
        await pwExpect(page.getByTestId("explore-level-setting")).toHaveCount(0);
        // Its Notes for the AI tip names planning and writing tests, not exploring.
        const tip = (id: string) => async () => {
            await page.goto(`${BASE}/#/projects/${id}/settings`);
            const help = page.getByRole("button", { name: "About notes for the AI" });
            await pwExpect(help).toBeVisible();
            await page.waitForLoadState("networkidle");
            return help.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? "");
        };
        expect(await tip(code)()).toMatch(/^Hints the AI reads when it plans and writes tests:/);
        expect(await tip(both)()).toMatch(/^Hints the AI reads when it explores, plans and writes tests:/);
        await pwExpect(page.getByTestId("explore-level-setting")).toBeVisible();
    });

    it("the Explore page starts from the project's level, and the choice reaches the job; a first exploration is Start exploring, with nothing to explore again", async () => {
        await page.goto(`${BASE}/#/new?project=${shop}`);
        const levels = page.getByTestId("explore-level");
        await pwExpect(levels.getByRole("radio", { name: /Deep/ })).toBeChecked();
        await pwExpect(page.getByRole("heading", { name: "Start exploring", level: 1 })).toBeVisible();
        await pwExpect(page.getByTestId("full-exploration")).toHaveCount(0);
        expect(await axeClean(page)).toEqual([]);
        await levels.getByRole("radio", { name: /Everything/ }).check();
        await page.getByRole("button", { name: "Start exploring" }).click();
        await pwExpect.poll(() => platform.repo.listJobs(shop).length).toBe(1);
        // The start ends on the project's page; waited for, so its late navigation never lands on the next test's page.
        await pwExpect(page).toHaveURL(new RegExp(`#/projects/${shop}$`));
        expect(platform.repo.listJobs(shop)[0]!.options).toMatchObject({ level: "everything", maxPages: 250, maxDepth: 6, maxScenarios: 150 });
        expect(platform.repo.listJobs(shop)[0]!.options.fullExploration).toBeFalsy();
    });

    it("once explored, the page is Explore again and offers Explore every page again", async () => {
        await page.goto(`${BASE}/#/new?project=${shop}`);
        await pwExpect(page.getByRole("heading", { name: "Explore again", level: 1 })).toBeVisible();
        await pwExpect(page.getByTestId("full-exploration")).not.toBeChecked();
        await page.getByTestId("full-exploration").check();
        const sent: Array<Record<string, unknown>> = [];
        await page.route("**/api/projects/*/test-generation", (route) => {
            sent.push(route.request().postDataJSON());
            return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Already exploring." }) });
        });
        await page.getByRole("button", { name: "Explore again" }).click();
        await pwExpect.poll(() => sent.length).toBe(1);
        expect(sent[0]).toMatchObject({ fullExploration: true });
        await page.unroute("**/api/projects/*/test-generation");
    });

    it("lays every level out the same: the radio inline with its name, at desktop and phone widths (F3 L8)", async () => {
        const shots = process.env.LEVEL_SHOTS;
        try {
            for (const width of [1280, 390]) {
                await page.setViewportSize({ width, height: 900 });
                await page.goto(`${BASE}/#/new?project=${shop}`);
                const levels = page.getByTestId("explore-level");
                await pwExpect(levels.getByRole("radio")).toHaveCount(3);
                for (const name of ["Thorough", "Deep", "Everything"]) {
                    const radio = (await levels.getByRole("radio", { name: new RegExp(`^${name} `) }).boundingBox())!;
                    const title = (await levels.getByText(name, { exact: true }).boundingBox())!;
                    // Beside its name, on the name's first line: never on a line of its own above it.
                    expect(radio.x + radio.width, name).toBeLessThanOrEqual(title.x);
                    expect(radio.y, name).toBeLessThan(title.y + title.height);
                }
                if (shots) {
                    fs.mkdirSync(shots, { recursive: true });
                    await levels.screenshot({ path: path.join(shots, `explore-levels-${width === 390 ? "phone" : "desktop"}.png`) });
                }
            }
        } finally {
            await page.setViewportSize({ width: 1280, height: 720 });
        }
    });

    it("AI screen review: Deep shows it checked when the model can read images, and unchecking sends visionChecks:false", async () => {
        const p2 = await page.context().newPage();
        // The page's own view of the server: an AI model is set up (nothing is ever sent to a model here: no worker runs the job).
        await p2.route("**/api/config", async (route) => {
            const res = await route.fetch();
            const body = await res.json();
            await route.fulfill({ response: res, json: { ...body, llm: { ...body.llm, configured: true } } });
        });
        await p2.route("**/api/me/ai", (route) => route.fulfill({ json: { chosen: null, problem: null, personal: [], organisational: [], canManageOrganisational: false, openServer: { configured: true, provider: "anthropic", model: "stand-in" } } }));
        await p2.goto(`${BASE}/#/new?project=${shop}`);
        const levels = p2.getByTestId("explore-level");
        // Thorough leaves the screen review out, so it offers no box; Deep includes it, and the box lets a person leave it out.
        await levels.getByRole("radio", { name: /Thorough/ }).check();
        await pwExpect(p2.getByTestId("screen-review")).toHaveCount(0);
        await levels.getByRole("radio", { name: /Deep/ }).check();
        await pwExpect(p2.getByRole("checkbox", { name: /AI screen review \(screenshots go to your AI provider\)/ })).toBeChecked();
        await pwExpect(p2.getByTestId("screen-review-hint")).toContainText("It is on for this run; untick it");
        expect(await axeClean(p2)).toEqual([]);
        await p2.getByTestId("screen-review").uncheck();
        // The words follow the box, not the level (FIX5: an unticked box said "This level includes it").
        await pwExpect(p2.getByTestId("screen-review-hint")).toContainText("It is off for this run; tick it");
        // The project already has a queued exploration (above), so only what the page sends is checked here.
        const sent: Array<Record<string, unknown>> = [];
        await p2.route("**/api/projects/*/test-generation", (route) => {
            sent.push(route.request().postDataJSON());
            return route.continue();
        });
        await p2.getByRole("button", { name: "Explore again" }).click();
        await pwExpect.poll(() => sent.length).toBe(1);
        expect(sent[0]).toMatchObject({ level: "deep", visionChecks: false });
        await p2.close();
    });
});

describe("explore by objectives", () => {
    const signIn = async (email: string, password: string) => {
        const page = await (await browser.newContext()).newPage();
        await page.goto(BASE);
        await page.getByLabel("Email").fill(email);
        await page.getByLabel("Password").fill(password);
        await page.getByRole("button", { name: "Sign in" }).click();
        await pwExpect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
        return page;
    };

    it("is on when never saved, sits beside the level on General only, and an owner turns it off; a refused save shows its sentence", async () => {
        expect(agentInputsStoreOf(platform).exploreByObjectives(shop)).toBe(true);
        const page = await signIn("owner@example.com", "the owner's long password");
        await page.goto(`${BASE}/#/projects/${shop}/settings`);
        const card = page.getByTestId("explore-objectives-setting");
        const box = card.getByRole("checkbox", { name: "Explore by objectives" });
        await pwExpect(box).toBeChecked();
        await pwExpect(card).toContainText("takes longer and uses more AI");
        await pwExpect(card).toContainText("Checks that submit forms need “Include API tests that change data”");
        await pwExpect(card.getByRole("button", { name: "Save" })).toBeDisabled();
        expect(await axeClean(page)).toEqual([]);
        // A save the server refuses: its sentence, and nothing saved.
        await page.route("**/api/projects/*/agent-inputs", (route) =>
            route.request().method() === "PUT" ? route.fulfill({ status: 403, json: { error: "You cannot change this project's settings." } }) : route.continue(),
        );
        await box.uncheck();
        await card.getByRole("button", { name: "Save" }).click();
        await pwExpect(card).toContainText("You cannot change this project's settings.");
        expect(agentInputsStoreOf(platform).exploreByObjectives(shop)).toBe(true);
        await page.unroute("**/api/projects/*/agent-inputs");
        await card.getByRole("button", { name: "Save" }).click();
        await pwExpect(card).toContainText("Later explorations no longer explore by objectives.");
        await pwExpect.poll(() => agentInputsStoreOf(platform).exploreByObjectives(shop)).toBe(false);
        await page.reload();
        await pwExpect(page.getByTestId("explore-objectives-setting").getByRole("checkbox", { name: "Explore by objectives" })).not.toBeChecked();
        // Only the selected tab's parts show: not on Sign-in.
        await page.goto(`${BASE}/#/projects/${shop}/settings?section=signin`);
        await page.waitForLoadState("networkidle");
        await pwExpect(page.getByTestId("explore-objectives-setting")).toHaveCount(0);
        await page.context().close();
    });

    it("a viewer sees the switch but cannot change it", async () => {
        const page = await signIn("vic@example.com", "vic's long password");
        await page.goto(`${BASE}/#/projects/${shop}/settings`);
        const card = page.getByTestId("explore-objectives-setting");
        await pwExpect(card.getByRole("checkbox", { name: "Explore by objectives" })).toBeDisabled();
        await pwExpect(card).toContainText("Only people who may change this project’s settings can change this.");
        await pwExpect(card.getByRole("button", { name: "Save" })).toHaveCount(0);
        // The level beside it is read-only for a viewer too, not a Save the server refuses.
        const level = page.getByTestId("explore-level-setting");
        await pwExpect(level.getByRole("radio", { name: /Deep/ })).toBeDisabled();
        await pwExpect(level).toContainText("Only people who may change this project’s settings can change this.");
        await pwExpect(level.getByRole("button", { name: "Save" })).toHaveCount(0);
        await page.context().close();
    });
});
