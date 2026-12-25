/**
 * Round 9, lane workflows (fast tier, no browser, scripted model): how the planner counts what a plan covers on apps routed by query,
 * plans the pages only some test accounts reached as one of them, and how the exploration's coverage counts the steps of a workflow.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { coverageOf, pursuitKey } from "../../../src/engine/explore/coverage.js";
import { objectivesFrom } from "../../../src/engine/explore/objectives.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { coverageModelOf } from "../../../src/engine/orchestrator.js";
import { knowledgeBlock, objectiveInputsOf, planCoverage, planScenarios, type KnowledgeWorkflow } from "../../../src/engine/planning/planner.js";
import type { AppModel, PageModel } from "../../../src/engine/understanding/app-model.js";
import { pathPattern } from "../../../src/engine/explore/state.js";

const page = (path: string, extra: Partial<PageModel> = {}): PageModel => ({
    url: `http://shop.test${path}`, path, title: path, type: "content", depth: 1, status: 200, headings: [], forms: [], components: [],
    links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [], ...extra,
});

const appOf = (pages: PageModel[], extra: Partial<AppModel> = {}): AppModel => ({
    url: "http://shop.test", origin: "http://shop.test", siteType: "ecommerce", purpose: "Shop", features: [], pages, navigation: [], apis: [], journeys: [],
    externalDependencies: [], documentedTestCases: [], authentication: { required: true, mechanisms: ["form"], loggedIn: true },
    stats: { pagesVisited: pages.length, pagesSkipped: 0, apisFound: 0, durationMs: 0 }, ...extra,
});

const idea = (title: string, startPath: string, extra: Record<string, unknown> = {}) => ({
    title, description: title, category: "Area", type: "functional" as const, priority: "high" as const, startPath,
    preconditions: [], expectedResults: [`"${title}" is shown`], requiresAuth: false, requiredData: [], requirements: [], ...extra,
});

describe("plan coverage", () => {
    it("counts the pages of an app routed by query one by one (r9 workflows-2)", () => {
        const model = appOf([page("/index.php?route=common/home"), page("/index.php?route=checkout/cart"), page("/index.php?route=account/order")]);
        const { untouched } = planCoverage(model, [idea("Search from the home page", "/index.php?route=common/home")]);
        expect(untouched.map((u) => u.page).sort()).toEqual(["/index.php?route=account/order", "/index.php?route=checkout/cart"]);
    });

    it("a page is named only by its whole address, and a search query still names its page", () => {
        const model = appOf([page("/"), page("/account"), page("/search")]);
        const { untouched } = planCoverage(model, [idea("Create an account at /accounts/new", "/"), idea("Results for shoes on /search?q=shoes", "/")]);
        expect(untouched.map((u) => u.page)).toEqual(["/account"]);
    });
});

describe("pages only some test accounts reached (r9 workflows-3)", () => {
    it("are shown to the planner with who reached them, and a scenario there signs in as that account", async () => {
        const people = { ...page("/admin/people", { forms: [{ purpose: "other", fields: [{ type: "text", label: "Name", required: true }], submitLabel: "Invite" }] }), reachedBy: ["admin"] };
        const prompts: string[] = [];
        const llm = {
            modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "",
            object: (async ({ prompt }: { prompt: string }) => {
                prompts.push(prompt);
                return { scenarios: prompts.length === 1 ? [idea("Invite a person", "/admin/people"), idea("Open the shop", "/")] : [] };
            }) as LlmClient["object"],
        } as LlmClient;
        const ctx: EngineContext = { config: loadConfig({}), llm, emit: () => undefined };
        const out = await planScenarios(ctx, appOf([page("/")], { rolePages: [people] }), { maxScenarios: 10, hasCredentials: true, roles: ["admin", "viewer"] });
        expect(prompts[0]).toMatch(/\/admin\/people .*reached only by the test account "admin"/);
        expect(out.find((s) => s.title === "Invite a person")).toMatchObject({ role: "admin", requiresAuth: true });
        expect(out.find((s) => s.title === "Open the shop")!.role).toBeUndefined();
    });
});

describe("exploration coverage of a workflow's steps (r9 workflows-4)", () => {
    it("counts a step on a page without a constrained form as exercised when the pursuit acted there", () => {
        const wf: KnowledgeWorkflow = { id: "W-pay", name: "Pay", preconditions: [], postconditions: ["The order is paid"], sourceType: "requirement", steps: [{ order: 0, action: "Open the cart" }] };
        const intel = { pages: [{ id: "page:/cart", path: "/cart", purpose: "", elements: [], forms: [], structures: [], interactions: [] }], transitions: [] };
        const inputs = objectiveInputsOf(intel as never, [{ ...wf, steps: [{ order: 0, action: "Open the cart", page: "page:/cart" }] }]);
        const model = coverageModelOf({ pages: [page("/cart")] }, inputs, []);
        const { objectives } = objectivesFrom(inputs, [], [wf], { maxObjectives: 10, budget: { steps: 30, minutes: 10, tokens: 300_000 } });
        const w = objectives.find((o) => o.kind === "workflow")!;
        const record = coverageOf({
            model,
            objectives,
            outcomes: [{ objectiveId: pursuitKey(w.id, "as_stated"), status: "completed", reason: "Pursued to the end.", actions: 1 }],
            actionLog: [{ seq: 1, objectiveId: pursuitKey(w.id, "as_stated"), state: `${pathPattern("/cart")}|main`, action: "click Pay", atMs: 1, result: "performed" }],
        });
        expect(record.workflowSteps).toMatchObject({ total: 1, exercised: 1 });
    });
});

describe("the planner's known workflows (r9 workflows-5)", () => {
    it("leave out an API document's chains, so the workflows the documents state are not cut for them", () => {
        const chain = (n: number): KnowledgeWorkflow => ({ id: `openapi-chain-${n}`, name: `chain ${n}`, preconditions: [], postconditions: [], sourceType: "openapi", steps: [{ order: 0, action: "POST /api/register" }, { order: 1, action: "GET /api/products" }] });
        const stated: KnowledgeWorkflow = { id: "wf-1", name: "Return a delivered order", preconditions: [], postconditions: ["The order shows Returned"], sourceType: "requirement", steps: [{ order: 0, action: "Open the order" }, { order: 1, action: "Click Return" }] };
        const block = knowledgeBlock({ rules: [], workflows: [...Array.from({ length: 30 }, (_, i) => chain(i)), stated] })!;
        expect(block).toContain("Return a delivered order");
        expect(block).not.toContain("POST /api/register");
    });
});
