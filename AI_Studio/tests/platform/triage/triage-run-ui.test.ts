/**
 * "Run AI triage (N new)" on a Bug Triage dashboard: a started run is followed every 2 s with a progress bar and the button off, the
 * dashboard reads its summary again when the run ends, Stop ends a going run and shows the server's sentence, and a run refused for
 * want of an AI key says the server's sentence with a link to Settings, AI keys. The triage API is stood in for with browser routes. Port 9731. Requires `web/dist` (vite build).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect as pwExpect } from "@playwright/test";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { DEFAULT_TRIAGE_SETTINGS } from "../../../src/platform/triage/types.js";
import type { Run, TriageSummary } from "../../../web/src/features/triage/types.js";

const PORT = 9731;
const BASE = `http://localhost:${PORT}`;
let browser: Browser;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let dataDir = "";
let projectId = "";

const run = (over: Partial<Run>): Run => ({ id: "r1", status: "running", total: 3, done: 0, failed: 0, message: null, startedAt: "2026-12-05T09:00:00.000Z", finishedAt: null, startedBy: null, model: "triage-model", live: null, ...over });
const summary = (newOrChanged: number, latest: Run | null): TriageSummary => ({
    tiles: { total: 3, critical: 0, high: 0, medium: 0, low: 0, duplicates: 0, awaitingApproval: 0 },
    insights: { fixNow: 0, duplicates: 0, invalid: 0, deferred: 0, awaiting: 0 },
    tabs: { all: 3, triaged: 0, needsReview: 0, duplicates: 0, critical: 0, defer: 0 },
    newOrChanged,
    openBugs: 3,
    lastAnalysisAt: null,
    run: latest,
    settings: DEFAULT_TRIAGE_SETTINGS,
    can: { write: true, approve: true, run: true, export: true },
});

/** Opens the dashboard; `handle` answers the run routes, the rest of the triage reads get empty answers. Counts summary reads. */
async function open(first: TriageSummary, handle: (rest: string, method: string, route: Route) => Promise<void> | undefined, after = summary(0, null)): Promise<{ page: Page; summaries: () => number }> {
    const page = await (await browser.newContext()).newPage();
    let summaries = 0;
    let current = first;
    await page.route(`**/api/projects/${projectId}/triage/**`, async (route) => {
        const req = route.request();
        const rest = new URL(req.url()).pathname.split("/triage/")[1]!;
        if (rest === "summary") {
            summaries++;
            const s = current;
            // After the first read the run has ended: the dashboard's reload sees `after` (by default nothing new).
            current = after;
            return route.fulfill({ json: s });
        }
        const handled = handle(rest, req.method(), route);
        if (handled) return handled;
        if (rest.startsWith("bugs")) return route.fulfill({ json: { items: [], total: 0 } });
        if (rest === "assignees") return route.fulfill({ json: { people: [] } });
        return route.continue();
    });
    await page.goto(`${BASE}/#/projects/${projectId}/triage`);
    await pwExpect(page.getByTestId("triage-run")).toBeVisible();
    return { page, summaries: () => summaries };
}

const reanalyse = async (page: Page) => {
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Re-analyse all bugs" }).click();
};

beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, "web/dist/index.html"))) throw new Error("web/dist is missing: build the web UI first");
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-triage-run-ui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: String(PORT), SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    server = await buildServer(platform);
    await server.listen({ port: PORT, host: "127.0.0.1" });
    projectId = platform.repo.createProject({ name: "Shop bugs" }).id as string;
    platform.db.run("UPDATE projects SET project_type = 'triage' WHERE id = ?", projectId);
    browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
    await browser?.close();
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("Run AI triage", () => {
    it("follows a run with a progress bar, keeps the button off, and reloads the dashboard when it ends", async () => {
        const looks = [run({ done: 1 }), run({ done: 2, failed: 1 }), run({ status: "done", done: 2, failed: 1, finishedAt: "2026-12-05T09:01:00.000Z" })];
        let starts = 0;
        let latestReads = 0;
        const { page, summaries } = await open(summary(3, null), (rest, method, route) => {
            if (rest === "runs" && method === "POST") {
                starts++;
                return route.fulfill({ status: 202, json: { run: run({}) } });
            }
            if (rest === "runs/latest") return route.fulfill({ json: { run: looks[Math.min(latestReads++, looks.length - 1)] } });
            return undefined;
        });
        const button = page.getByRole("button", { name: "Run AI triage (3 new)" });
        await button.click();
        expect(starts).toBe(1);
        await pwExpect(page.getByRole("progressbar", { name: "AI triage progress" })).toBeVisible();
        await pwExpect(button).toBeDisabled();
        await pwExpect(page.getByText("Analysed 1 of 3 bugs")).toBeVisible({ timeout: 5000 });
        await pwExpect(page.getByText("Analysed 2 of 3 bugs, 1 failed")).toBeVisible({ timeout: 5000 });
        const before = summaries();
        await pwExpect(page.getByRole("progressbar")).toHaveCount(0, { timeout: 5000 });
        await pwExpect.poll(summaries).toBeGreaterThan(before);
        // Followed until it ended: the third look found it done.
        expect(latestReads).toBe(3);
        await page.context().close();
    });

    it("shows the model, the time, each bug being worked on with its step and the last problem; afterwards the model, time and tokens", async () => {
        const live: Run["live"] = {
            working: [
                { ref: "BUG-3", title: "Pay button does nothing", step: "comparing" },
                { ref: "BUG-4", title: "Receipt email missing", step: "analysing" },
            ],
            problem: "BUG-1: the answer was cut off at the length limit",
        };
        const going = run({ done: 1, failed: 1, startedAt: new Date(Date.now() - 65_000).toISOString(), live });
        const ended = run({ status: "done", done: 2, failed: 1, startedAt: "2026-12-05T09:00:00.000Z", finishedAt: "2026-12-05T09:02:05.000Z", inputTokens: 9000, outputTokens: 3345 });
        let reads = 0;
        const { page } = await open(
            summary(3, going),
            (rest, _method, route) => (rest === "runs/latest" ? route.fulfill({ json: { run: reads++ < 1 ? going : ended } }) : undefined),
            summary(0, ended),
        );
        const card = page.getByTestId("triage-run");
        await pwExpect(card.getByText("Analysed 1 of 3 bugs, 1 failed")).toBeVisible();
        await pwExpect(card.getByTestId("run-facts")).toHaveText(/^Model triage-model, 1 min \d+ s so far$/);
        const now = card.getByRole("list", { name: "Working on now" }).getByRole("listitem");
        await pwExpect(now).toHaveCount(2);
        await pwExpect(now.nth(0)).toContainText("BUG-3 Pay button does nothing");
        await pwExpect(now.nth(0)).toContainText("Comparing with possible duplicates");
        await pwExpect(now.nth(1)).toContainText("BUG-4 Receipt email missing");
        await pwExpect(now.nth(1)).toContainText("Analysing");
        await pwExpect(card.getByText("Last problem: BUG-1: the answer was cut off at the length limit")).toBeVisible();
        // The run ends: what it did stays in sight; the model, how long it took and the tokens are folded under it.
        await pwExpect(card.getByText("Last run analysed 2 of 3 bugs, 1 failed")).toBeVisible({ timeout: 5000 });
        await pwExpect(card.getByTestId("run-facts")).toBeHidden();
        await card.getByText("Last run analysed 2 of 3 bugs, 1 failed").click();
        await pwExpect(card.getByTestId("run-facts")).toBeVisible();
        await pwExpect(card.getByTestId("run-facts")).toHaveText(`Model triage-model, took 2 min 5 s, ${(12345).toLocaleString()} tokens`);
        await pwExpect(card.getByRole("list", { name: "Working on now" })).toHaveCount(0);
        await page.context().close();
    });

    it("stops a going run with Stop next to the progress bar, and says how far it got", async () => {
        const message = "Stopped by Olga. Analysed 1 of 3 bugs.";
        const ended = run({ status: "stopped", done: 1, message, finishedAt: "2026-12-05T09:01:00.000Z" });
        const stops: string[] = [];
        const { page, summaries } = await open(
            summary(2, run({ done: 1 })),
            (rest, method, route) => {
                if (rest === "runs/r1/stop" && method === "POST") {
                    stops.push(rest);
                    return route.fulfill({ json: { run: ended } });
                }
                if (rest === "runs/latest") return route.fulfill({ json: { run: stops.length ? ended : run({ done: 1 }) } });
                return undefined;
            },
            summary(2, ended),
        );
        await pwExpect(page.getByRole("progressbar", { name: "AI triage progress" })).toBeVisible();
        const before = summaries();
        await page.getByTestId("triage-run").getByRole("button", { name: "Stop" }).click();
        await pwExpect(page.getByRole("progressbar")).toHaveCount(0);
        await pwExpect(page.getByTestId("triage-run").getByText(message)).toBeVisible();
        await pwExpect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
        await pwExpect.poll(summaries).toBeGreaterThan(before);
        expect(stops).toEqual(["runs/r1/stop"]);
        await page.context().close();
    });

    it("says the server's sentence and links to AI keys when there is no key", async () => {
        const { page } = await open(summary(2, null), (rest, method, route) =>
            rest === "runs" && method === "POST" ? route.fulfill({ status: 422, json: { error: "Add your AI key in Settings, AI keys, then run again." } }) : undefined,
        );
        await page.getByRole("button", { name: "Run AI triage (2 new)" }).click();
        const alert = page.getByTestId("triage-run").getByRole("alert");
        await pwExpect(alert).toContainText("Add your AI key in Settings, AI keys, then run again.");
        await pwExpect(alert.getByRole("link", { name: "Open Settings, AI keys" })).toHaveAttribute("href", "#/settings#ai-keys");
        await page.context().close();
    });

    it("re-analyses all open bugs after a confirmation that says what stays; Cancel sends nothing", async () => {
        const posts: unknown[] = [];
        let { page } = await open(summary(0, null), (rest, method, route) => {
            if (rest !== "runs" || method !== "POST") return undefined;
            posts.push(route.request().postDataJSON());
            return route.fulfill({ status: 202, json: { run: run({ status: "done", done: 3, finishedAt: "2026-12-05T09:01:00.000Z" }) } });
        });
        const panel = page.getByTestId("triage-run");
        await reanalyse(page);
        await pwExpect(panel.getByText("The AI analyses all 3 open bugs again with its current instructions. Values a person set or accepted stay.")).toBeVisible();
        await panel.getByRole("button", { name: "Cancel" }).click();
        expect(posts).toEqual([]);
        await page.context().close();
        // Over one run's 200 bugs, it says how many this press takes.
        const big = await open({ ...summary(0, null), openBugs: 450 }, () => undefined);
        await reanalyse(big.page);
        await pwExpect(big.page.getByText("The AI analyses the 200 open bugs analysed longest ago, of 450, again with its current instructions. Press again for the rest.", { exact: false })).toBeVisible();
        await big.page.context().close();
        ({ page } = await open(summary(0, null), (rest, method, route) => {
            if (rest !== "runs" || method !== "POST") return undefined;
            posts.push(route.request().postDataJSON());
            return route.fulfill({ status: 202, json: { run: run({ status: "done", done: 3, finishedAt: "2026-12-05T09:01:00.000Z" }) } });
        }));
        const again = page.getByTestId("triage-run");
        await reanalyse(page);
        await again.getByRole("button", { name: "Re-analyse all", exact: true }).click();
        await pwExpect(again.getByText("Last run analysed 3 of 3 bugs")).toBeVisible();
        expect(posts).toEqual([{ all: true }]);
        await page.context().close();
    });

    it("Re-analyse all bugs is off with the reason when no bug is open, and while a run goes it is not offered", async () => {
        const { page } = await open({ ...summary(0, null), openBugs: 0 }, () => undefined);
        await page.getByRole("button", { name: "More" }).click();
        await pwExpect(page.getByRole("menuitem", { name: "Re-analyse all bugs" })).toBeDisabled();
        await pwExpect(page.getByText("No open bugs to analyse.")).toBeVisible();
        await page.context().close();
        const going = await open(summary(1, run({})), (rest) => (rest === "runs/latest" ? new Promise(() => {}) : undefined));
        await pwExpect(going.page.getByRole("progressbar")).toBeVisible();
        await pwExpect(going.page.getByRole("button", { name: "More" })).toHaveCount(0);
        await going.page.context().close();
    });

    it("is the main action only while bugs are new or changed; else reviewing the waiting ones is", async () => {
        const waiting = { ...summary(0, null), tiles: { ...summary(0, null).tiles, awaitingApproval: 3 } };
        const { page } = await open(waiting, () => undefined);
        const actions = page.getByTestId("quick-actions");
        await pwExpect(actions.getByRole("button", { name: /Run AI triage/ })).toHaveCount(0);
        await pwExpect(actions.getByRole("link", { name: "Review the waiting bugs" })).toHaveAttribute("href", `#/projects/${projectId}/triage?tab=needsReview`);
        await page.context().close();
        const fresh = await open({ ...waiting, newOrChanged: 2 }, () => undefined);
        await pwExpect(fresh.page.getByRole("button", { name: "Run AI triage (2 new)" })).toBeEnabled();
        await pwExpect(fresh.page.getByRole("link", { name: "Review the waiting bugs" })).toHaveCount(0);
        await fresh.page.context().close();
        // Nothing else to do and no permission to run: the button says why it is off.
        const barred = await open({ ...summary(2, null), can: { write: true, approve: true, run: false, export: true } }, () => undefined);
        const button = barred.page.getByRole("button", { name: "Run AI triage (2 new)" });
        await pwExpect(button).toHaveAttribute("aria-disabled", "true");
        await button.focus();
        await pwExpect(barred.page.getByText("You may not run AI triage in this project.")).toBeVisible();
        await barred.page.context().close();
    });
});
