/**
 * Round 10, lane workflows (fast tier, no browser, scripted model). How a re-written test keeps the project's data-changes switch (owner
 * decision r9-31), how journey steps are tied to pages and requests, and how the planner's coverage-gap pass gets the page detail of a
 * link no scenario follows. The test writer and the validation batch are stand-ins that record what they were given.
 */
import { describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({ writer: [] as Array<Record<string, unknown>>, validation: [] as Array<Record<string, unknown>> }));
vi.mock("../../../src/engine/discovery/browser.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/discovery/browser.js")>()),
    launchChromium: async () => ({ close: async () => undefined }),
}));
vi.mock("../../../src/engine/web/author.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/web/author.js")>()),
    authorWebSpec: async (input: Record<string, unknown> & { resume?: { prefix: unknown[] } }) => {
        asked.writer.push(input);
        const extra = { action: "assert", check: "visible", locator: { by: "css", value: "#total" }, description: "" };
        return { status: "complete", steps: [...(input.resume?.prefix ?? [{ action: "navigate", url: "/" }]), extra], testData: {}, explanation: "stand-in writer" };
    },
}));
vi.mock("../../../src/engine/validation/validator.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/validation/validator.js")>()),
    validateBatch: async (_ctx: unknown, deps: Record<string, unknown>) => {
        asked.validation.push(deps);
        return [];
    },
}));

import { loadConfig } from "../../../src/config.js";
import { runPlainAuthoring, type PlainRequest } from "../../../src/engine/authoring/plain.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { fragmentFromExploration } from "../../../src/engine/intel/from-exploration.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { checkStrength } from "../../../src/engine/mutation/strength.js";
import type { GenerationSink } from "../../../src/engine/orchestrator.js";
import { planScenarios } from "../../../src/engine/planning/planner.js";
import { buildScreenMap } from "../../../src/engine/screenmap/map.js";
import { ScenarioSchema, TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { AppModel, PageModel } from "../../../src/engine/understanding/app-model.js";
import { repairWeb } from "../../../src/engine/validation/repair.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

const O = "http://shop.test";
const page = (path: string, extra: Partial<PageModel> = {}): PageModel => ({
    url: `${O}${path}`, path, title: path, type: "content", depth: 1, status: 200, headings: [], forms: [], components: [],
    links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [], ...extra,
});
const appOf = (pages: PageModel[], extra: Partial<AppModel> = {}): AppModel => ({
    url: O, origin: O, siteType: "ecommerce", purpose: "Shop", features: [], pages, navigation: [], apis: [], journeys: [],
    externalDependencies: [], documentedTestCases: [], authentication: { required: false, mechanisms: [], loggedIn: false },
    stats: { pagesVisited: pages.length, pagesSkipped: 0, apisFound: 0, durationMs: 0 }, ...extra,
});
const llmOf = (object: LlmClient["object"]) => ({ modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object }) as unknown as LlmClient;

const steps = [{ action: "navigate", url: "/cart" }, { action: "assert", check: "text", locator: { by: "css", value: "#total" }, expected: "Total: $25.00" }] as Step[];
const specOf = (origin: "browser-agent" | "plain-english") => TestSpecSchema.parse({ testId: "WEB-001", title: "The cart total", kind: "web", steps, source: { origin } });
const scenario = ScenarioSchema.parse({ scenarioId: "S-001", title: "The cart total", description: "The cart total", category: "Cart", expectedResults: ["The total is $25.00"] });

describe("a re-written test keeps the project's data-changes switch (owner decision r9-31)", () => {
    const failed: ScriptRun = { testId: "WEB-001", status: "failed", durationMs: 1, failedStepIndex: 1, error: "locator #total not found", steps: [], artifacts: [], responses: [] };
    const repairOf = async (origin: "browser-agent" | "plain-english", allowPurchases?: boolean) => {
        asked.writer.length = 0;
        const llm = llmOf((async () => ({ category: "locator", fixable: true, reason: "The total has another id." })) as LlmClient["object"]);
        await repairWeb({ ctx: { config: loadConfig({}), llm, emit: () => undefined }, browser: {} as never, baseUrl: O, model: appOf([]), scenario, spec: specOf(origin), run: failed, ...(allowPurchases ? { allowPurchases } : {}) });
        expect(asked.writer).toHaveLength(1);
        return asked.writer[0]!;
    };

    it("a repair of the writer's test adds, changes or deletes no record while the switch is off, and may pay while it is on", async () => {
        const off = await repairOf("browser-agent");
        expect(off.readOnly).toBe(true);
        expect(off.allowPurchases).toBeUndefined();
        const on = await repairOf("browser-agent", true);
        expect(on.allowPurchases).toBe(true);
        expect(on.readOnly).toBeUndefined();
    });

    it("a repair of a plain-English test keeps the saves its description asks for (r9-30)", async () => {
        expect((await repairOf("plain-english")).readOnly).toBeUndefined();
    });

    it("a stronger check of the writer's test is written under the same switch", async () => {
        // Every deliberate fault is missed (each replay passes), so the test is rewritten once.
        const executor: ScriptExecutor = { name: "fake", async execute(_a, batch) { return batch.scripts.map((s) => ({ testId: s.testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] })); } };
        for (const dataChanges of [false, true]) {
            asked.writer.length = 0;
            const config = loadConfig({});
            await checkStrength(
                { config, llm: { modelName: "scripted" } as never, emit: () => undefined },
                { scratchDir: config.scratchDir, env: { baseUrl: O, headless: true }, render: { baseUrl: O }, workers: 1, executor, browser: {} as never, baseUrl: O, model: appOf([]), limit: Infinity, dataChanges },
                [{ spec: specOf("browser-agent"), validationStatus: "VALIDATED", scenario }],
                { async onScored() {} },
            );
            expect(asked.writer).toHaveLength(1);
            expect(asked.writer[0]!.readOnly === true).toBe(!dataChanges);
            expect(asked.writer[0]!.allowPurchases === true).toBe(dataChanges);
        }
    });

    it("a plain-English test's repairs get the switch its writer had (r9-1)", async () => {
        const sink = (): GenerationSink => {
            let keys = 0;
            return new Proxy({} as GenerationSink, {
                get: (_t, k) => {
                    if (k === "then" || k === "loadMemory" || k === "saveMemory" || k === "restoreTest" || k === "rememberPhone" || k === "saveCleanup") return undefined;
                    if (k === "agentAction") return () => undefined;
                    return async (...args: unknown[]) => {
                        if (k === "nextTestKey") return `${String(args[0])}-${String(++keys).padStart(3, "0")}`;
                        if (k === "createTest") return { id: `t${++keys}`, testId: (args[0] as { spec: { testId: string } }).spec.testId };
                        if (k === "startAgentRun") return "run-1";
                        return undefined;
                    };
                },
            });
        };
        for (const allowChanges of [true, false]) {
            asked.validation.length = 0;
            const req: PlainRequest = { description: "Add a product named Lamp and check it is listed", kind: "web", url: `${O}/`, model: null, allowChanges };
            await runPlainAuthoring({ config: loadConfig({}), llm: llmOf((async () => ({})) as LlmClient["object"]), emit: () => undefined }, req, sink());
            expect(asked.validation).toHaveLength(1);
            expect(asked.validation[0]!.allowPurchases === true).toBe(allowChanges);
        }
    });
});

describe("journey steps and the pages they happen on", () => {
    it("a control is named by a step only as whole words: the button Add is not in \"Enter the delivery address\"", () => {
        const model = appOf(
            [
                page("/cart", { components: [{ role: "button", name: "Add", locatorHint: "" }], interactions: [{ control: "Add", method: "POST", path: "/api/cart-items" }] } as Partial<PageModel>),
                page("/delivery"),
                page("/checkout"),
            ],
            { journeys: [{ name: "Checkout", description: "", priority: "critical", requiresAuth: false, steps: ["Open the cart", "Enter the delivery address", "Place the order on the checkout page"], pages: ["/cart", "/delivery", "/checkout"] }] } as Partial<AppModel>,
        );
        const wf = fragmentFromExploration({ model, ref: O, now: "2026-12-25T00:00:00.000Z" }).model.workflows[0]!;
        expect(wf.steps.map((s) => s.page)).toEqual(["page:/cart", "page:/delivery", "page:/checkout"]);
        expect(wf.steps[1]!.endpoint).toBeUndefined();
    });
});

describe("the planner's coverage-gap pass", () => {
    it("gets the page detail of a link no scenario follows on an app routed by query", async () => {
        const home = page("/index.php?route=common/home", { headings: ["Your Store"], components: [{ role: "link", name: "Wish List", locatorHint: "" }] });
        const wishlist = page("/index.php?route=account/wishlist", { headings: ["My Wish List"] });
        const screenMap = buildScreenMap({ pages: [home, wishlist], transitions: [{ from: home.url, to: wishlist.url, label: "Wish List", via: "link" }] });
        const prompts: string[] = [];
        const llm = llmOf((async ({ prompt }: { prompt: string }) => {
            prompts.push(prompt);
            const first = { title: "Search from the home page", description: "Search for a phone", category: "Search", type: "functional", priority: "high", startPath: "/index.php?route=common/home", preconditions: [], expectedResults: ['"Phones" results are listed'], requiresAuth: false, requiredData: [], requirements: [] };
            return { scenarios: prompts.length === 1 ? [first] : [] };
        }) as LlmClient["object"]);
        await planScenarios({ config: loadConfig({}), llm, emit: () => undefined }, appOf([home, wishlist], { screenMap }), { maxScenarios: 10, hasCredentials: false });
        const gap = prompts.find((p) => p.includes('"Wish List" leads to'));
        expect(gap, "a gap call names the link").toBeDefined();
        expect(gap!.split("Their page detail:")[1] ?? "").toContain("### /index.php?route=common/home");
    });
});
