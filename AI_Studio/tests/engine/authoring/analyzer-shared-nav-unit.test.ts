/**
 * The understanding prompt of a larger crawl (quality round 2026-12-11, explore-10): a navigation bar on every page is listed once, so each
 * page's own controls still reach the AI instead of being cut off behind the bar. Scripted model, no browser.
 */
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { llmClientFromModel } from "../../../src/engine/llm/provider.js";
import { ResilientModel, type ModelV3 } from "../../../src/engine/llm/resilience.js";
import { analyzeApplication } from "../../../src/engine/understanding/analyzer.js";
import type { AppModel, PageModel } from "../../../src/engine/understanding/app-model.js";

const SIDEBAR = Array.from({ length: 40 }, (_, i) => `Section ${String.fromCharCode(65 + (i % 26))}${i}`);
const page = (n: number, sidebar = SIDEBAR): PageModel => ({
    url: `http://records.test/records/${n}`, path: `/records/${n}`, title: `Record ${n}`, type: "detail", depth: 1, status: 200, headings: [`Record ${n}`], forms: [],
    components: [...sidebar.map((s) => ({ role: "link", name: s, locatorHint: "" })), { role: "button", name: `Archive record ${n}`, locatorHint: "" }],
    links: [], text: "", apiCalls: [], revealed: [], consoleErrors: [],
    aria: [`- banner:`, `  - link "Records home"`, `- navigation "Sidebar":`, ...sidebar.map((s) => `  - link "${s}"`), `- main:`, `  - heading "Record ${n}" [level=1]`, `  - button "Archive record ${n}"`].join("\n"),
});
const PAGES = Array.from({ length: 60 }, (_, i) => page(i + 1));
const base = (pages: PageModel[] = PAGES): Omit<AppModel, "siteType" | "purpose" | "features" | "journeys"> => ({
    url: "http://records.test", origin: "http://records.test", pages, navigation: [], apis: [], externalDependencies: [], documentedTestCases: [],
    authentication: { required: false, mechanisms: [], loggedIn: false }, stats: { pagesVisited: pages.length, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
});
const fast = { baseDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 2000, deadlineMs: 10_000, breakerFailures: 3, breakerCooldownMs: 60_000 };

async function firstPrompt(pages: PageModel[]): Promise<string> {
    const prompts: string[] = [];
    const m = new MockLanguageModelV3({
        doGenerate: async (o) => {
            prompts.push(JSON.stringify(o.prompt));
            return { content: [{ type: "text", text: "not json" }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
        },
    });
    const llm = llmClientFromModel(new ResilientModel([{ name: "m", provider: "x", breakerKey: "x", model: m as unknown as ModelV3 }], { policy: fast }), "m");
    const ctx: EngineContext = { config: loadConfig({}), llm, emit: () => undefined };
    await analyzeApplication(ctx, base(pages)).catch(() => undefined);
    return prompts[0]!;
}

describe("the understanding prompt", () => {
    it("lists a navigation bar shared by every page once, and keeps each page's own button", async () => {
        const first = await firstPrompt(PAGES);
        for (const p of PAGES) expect(first).toContain(`Archive record ${p.path.split("/")[2]}`);
        // The sidebar is said once, not 60 times.
        expect(first.split(SIDEBAR[39]!).length - 1).toBe(2);
    });

    it("a shared menu longer than the head still reaches the AI: links past the head's cut stay on the pages", async () => {
        const menu = Array.from({ length: 100 }, (_, i) => `Long navigation section number ${i} of the menu`);
        const first = await firstPrompt([1, 2, 3].map((n) => page(n, menu)));
        for (const name of menu) expect(first, name).toContain(name);
    });
});
