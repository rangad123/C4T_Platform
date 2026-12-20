/**
 * The browser "back" step in a real browser (owner decision 49, audit r4-bps-11: "The tools provide no browser Back action", so the
 * "Browser Back returns from notes to the dashboard" requirement could not be tested). The interpreter goes back in the history, and the
 * AI writer can call a back tool that records the step. Scripted model double (never a real model). The text format, the generated
 * script and the refusals are in back-step-unit.test.ts.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MockLanguageModelV3 } from "ai/test";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { launchChromium } from "../../../src/engine/discovery/browser.js";
import { ScenarioSchema } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { authorWebSpec } from "../../../src/engine/web/author.js";
import { executeStep } from "../../../src/engine/web/interpreter.js";

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><title>${title}</title></head><body>${body}</body></html>`;
const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url === "/b" ? page("Notes", `<h1>Notes</h1>`) : page("Dashboard", `<h1>Dashboard</h1><a href="/b">Notes</a>`));
});
let base = "";
let browser: Browser;
beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await launchChromium(true);
}, 30_000);
afterAll(async () => {
    await browser?.close();
    server.close();
});

describe("the back step", () => {
    it("returns the interpreter to the page before", async () => {
        const p = await browser.newPage();
        try {
            await executeStep(p, { action: "navigate", url: "/a", description: "" }, {}, base);
            await executeStep(p, { action: "navigate", url: "/b", description: "" }, {}, base);
            expect(new URL(p.url()).pathname).toBe("/b");
            await executeStep(p, { action: "back", description: "" }, {}, base);
            expect(new URL(p.url()).pathname).toBe("/a");
        } finally {
            await p.close();
        }
    }, 30_000);

    it("is a tool the AI writer can call, and the test it writes keeps the step", async () => {
        const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
        const call = (id: string, toolName: string, input: unknown) => ({ type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) });
        const turns = [
            [call("a", "click", { target: { by: "role", role: "link", value: "Notes" } })],
            [call("b", "back", { why: "Press the browser's Back button" })],
            [call("c", "assert", { check: "visible", target: { by: "role", role: "heading", value: "Dashboard" } })],
            [call("d", "finish", { result: "complete", explanation: "Back returned to the dashboard" })],
        ];
        let turn = 0;
        const model = new MockLanguageModelV3({
            doGenerate: async () => {
                const content = turns[turn++];
                if (!content) return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] };
                return { content, finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] };
            },
        });
        const ctx: EngineContext = {
            config: loadConfig({}),
            emit: () => undefined,
            llm: { modelName: "scripted", model, usage: { inputTokens: 0, outputTokens: 0 }, object: async () => ({}) as never, text: async () => "OK" },
        };
        const appModel: AppModel = {
            url: base, origin: base, siteType: "other", purpose: "fixture", features: [], pages: [], navigation: [], apis: [], journeys: [],
            authentication: { required: false, mechanisms: [], loggedIn: false }, externalDependencies: [], documentedTestCases: [],
            stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
        };
        const observations: Record<string, string> = {};
        const scenario = ScenarioSchema.parse({ scenarioId: "S-BACK", title: "Back returns to the dashboard", description: "The Back button must work", category: "Navigation", startPath: "/", expectedResults: ["The dashboard shows again"] });
        const out = await authorWebSpec({ ctx, browser, baseUrl: base, model: appModel, scenario, onAction: (a) => (observations[a.tool] = a.observation) });
        expect(out, out.explanation).toMatchObject({ status: "complete" });
        expect(out.steps.map((s) => s.action)).toEqual(["navigate", "click", "back", "assert"]);
        expect(observations.back).toContain(`url=${base}/`);
    }, 90_000);
});
