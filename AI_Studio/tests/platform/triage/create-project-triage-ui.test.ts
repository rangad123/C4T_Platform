/**
 * Create a project with the Bug Triage type, in a real browser against a real platform (port 9720, no access key): the three
 * project type cards; choosing Bug Triage hides the platform, app and agents and shows the setup (two bug data sources, nine
 * triage options, all on, no workflow choice); at least one source is needed; what is sent; the AI agent flow is unchanged.
 * Requires `web/dist` (vite build).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";

const PORT = 9720;
const BASE = `http://127.0.0.1:${PORT}`;
let browser: Browser;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let dataDir = "";
let page: Page;

const OPTIONS = [
    "Bug description analysis",
    "Bug categorisation",
    "Duplicate detection (with review)",
    "Severity recommendation",
    "Priority recommendation",
    "Developer assignment",
    "Root cause analysis (assist only)",
    "Final triage approval (human decision)",
    "Bug closure (human verification)",
];

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the web UI first");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-create-triage-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "create-triage-ui-secret-key-01234" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
}, 60_000);
afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const visitCreate = async () => {
    await page.goto("about:blank");
    await page.goto(`${BASE}/#/create`);
    await pwExpect(page.getByTestId("create-project")).toBeVisible();
};

describe("Create a project: Bug Triage", () => {
    it("offers three project types, none chosen; Bug Triage swaps the platform, app and agents for the triage setup", async () => {
        await visitCreate();
        const form = page.getByTestId("create-project");
        const types = form.getByRole("group", { name: "Project type" });
        await pwExpect(types.getByRole("radio")).toHaveCount(3);
        for (const name of [/^AI agent/, /^Code/, /^Bug Triage/]) await pwExpect(types.getByRole("radio", { name })).not.toBeChecked();
        await pwExpect(form.getByRole("group", { name: "Platform" })).toBeVisible();
        await pwExpect(form.getByTestId("triage-setup")).toHaveCount(0);

        await types.getByRole("radio", { name: /^Bug Triage/ }).check();
        await pwExpect(form.getByRole("group", { name: "Platform" })).toHaveCount(0);
        await pwExpect(form.getByLabel("Application URL")).toHaveCount(0);
        const setup = form.getByTestId("triage-setup");
        const sources = setup.getByRole("group", { name: "Bug data source" });
        await pwExpect(sources.getByRole("checkbox")).toHaveCount(2);
        await pwExpect(sources.getByRole("checkbox", { name: /^Import file/ })).toBeChecked();
        await pwExpect(sources.getByRole("checkbox", { name: /^Manual entry/ })).toBeChecked();
        const options = setup.getByRole("group", { name: "Triage options" });
        await pwExpect(options.getByRole("checkbox")).toHaveCount(9);
        for (const o of OPTIONS) await pwExpect(options.getByRole("checkbox", { name: o, exact: true })).toBeChecked();
        // One fixed workflow: nothing to choose it with.
        await pwExpect(setup.getByRole("combobox")).toHaveCount(0);

        // Back to a testing type: the platform returns and the setup goes.
        await types.getByRole("radio", { name: /^Code/ }).check();
        await pwExpect(form.getByRole("group", { name: "Platform" })).toBeVisible();
        await pwExpect(form.getByTestId("triage-setup")).toHaveCount(0);
    });

    it("needs at least one bug data source, then sends the type and setup without a platform or mode", async () => {
        await visitCreate();
        const form = page.getByTestId("create-project");
        const posts: Array<Record<string, unknown>> = [];
        await page.route("**/api/projects", async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            posts.push(route.request().postDataJSON());
            await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "p-triage-sent" }) });
        });
        await form.getByLabel("Project name").fill("Support bugs");
        await form.getByRole("radio", { name: /^Bug Triage/ }).check();
        const sources = form.getByRole("group", { name: "Bug data source" });
        await sources.getByRole("checkbox", { name: /^Import file/ }).uncheck();
        await sources.getByRole("checkbox", { name: /^Manual entry/ }).uncheck();
        await form.getByRole("button", { name: "Create project" }).click();
        // Said under the sources at once, and again by the form on Create; nothing is sent.
        await pwExpect(form.getByText("Choose at least one bug data source.")).toHaveCount(2);
        expect(posts).toHaveLength(0);

        await sources.getByRole("checkbox", { name: /^Manual entry/ }).check();
        await form.getByRole("checkbox", { name: "Root cause analysis (assist only)" }).uncheck();
        await form.getByRole("button", { name: "Create project" }).click();
        await pwExpect.poll(() => posts.length).toBe(1);
        const body = posts[0]!;
        expect(body).toMatchObject({ name: "Support bugs", projectType: "triage", triageSettings: { sources: ["manual"] } });
        const options = (body.triageSettings as { options: Record<string, boolean> }).options;
        expect(Object.entries(options).filter(([, on]) => !on).map(([k]) => k)).toEqual(["rootCause"]);
        expect(Object.keys(options)).toHaveLength(9);
        expect(body).not.toHaveProperty("platforms");
        expect(body).not.toHaveProperty("testingModes");
        expect(body).not.toHaveProperty("agents");
        await pwExpect(page).toHaveURL(/#\/projects\/p-triage-sent$/);
        await page.unroute("**/api/projects");
    });

    it("an AI agent project is made as before: platform, address and one mode, no triage fields", async () => {
        await visitCreate();
        const form = page.getByTestId("create-project");
        await form.getByLabel("Project name").fill("Gift shop");
        await form.getByRole("radio", { name: /^AI agent/ }).check();
        await pwExpect(form.getByRole("group", { name: "Platform" }).getByRole("radio", { name: /^Web/ })).toBeChecked();
        await form.getByLabel("Application URL").fill("https://gifts.example.com/");
        await form.getByRole("button", { name: "Create project" }).click();
        await pwExpect(page).toHaveURL(/#\/projects\/[^/]+$/);
        const made = platform.repo.listProjects().find((p) => p.name === "Gift shop") as Record<string, unknown> | undefined;
        expect(made).toBeTruthy();
        const detail = await (await fetch(`${BASE}/api/projects/${made!.id}`, { headers: { "x-requested-with": "ai-studio" } })).json();
        expect(detail.testingModes).toEqual(["agent"]);
        expect(detail.platforms).toEqual(["web"]);
        expect(detail.projectType ?? "testing").toBe("testing");
    });
});
