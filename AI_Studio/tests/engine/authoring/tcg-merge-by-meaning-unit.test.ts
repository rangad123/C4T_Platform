/**
 * Test Case Generation, owner 2026-11-29: a re-run adds only the cases that are really new ("merge by meaning"), and one run plans a
 * shared part (header search, discount code) once, not once per page. The cases are the MM-LIVE practice store's own, as the AI wrote
 * them in two runs of one project (tests/fixtures/tcg-reworded-runs.json): the second run reworded nearly every title.
 * No AI, no browser.
 *
 *   npx vitest run -c vitest.fast.config.ts tests/engine/authoring/tcg-merge-by-meaning-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { caseSimilarity, OTHER_PAGE_MATCH, SAME_PAGE_MATCH } from "../../../src/engine/manual/case-similarity.js";
import { PlanSchema, planScenarios } from "../../../src/engine/planning/planner.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { mergeCaseRuns, type CaseRunInput } from "../../../src/platform/cases/outcome.js";
import live from "../../fixtures/tcg-reworded-runs.json" with { type: "json" };

type Live = (typeof live.run1)[number];
const kase = (c: Live, requirement = "") => ({ ...c, type: "automated" as const, priority: "high" as const, preconditions: [], requirement });
const run = (jobId: string, cases: Live[], requirement = ""): CaseRunInput => ({
    run: { jobId, startedAt: `2026-11-29T1${jobId.slice(-1)}:00:00Z`, status: "completed" },
    part: { pages: [...new Set(cases.map((c) => c.page))].map((path) => ({ path, url: `https://shop.test${path}`, title: path, purpose: "" })), edges: [], cases: cases.map((c) => kase(c, requirement)), failed: [] },
});
const byTitle = (title: string) => [...live.run1, ...live.run2].find((c) => c.title === title)!;

describe("a re-run merges by meaning", () => {
    const merged = mergeCaseRuns([run("job-1", live.run1), run("job-2", live.run2)]);
    const idOf = (title: string) => merged.byRun.get("job-2")!.cases[live.run2.findIndex((c) => c.title === title)];
    const firstId = (title: string) => `TC-${String(live.run1.findIndex((c) => c.title === title) + 1).padStart(3, "0")}`;

    it("gives a reworded case the number of the earlier one on the same page", () => {
        expect(idOf("Login fails with an incorrect password")).toBe(firstId("Login fails with an incorrect password or unknown email"));
        expect(idOf("Login rejects an invalid email format and empty required fields")).toBe(firstId("Sign in with an empty email and password is rejected"));
        expect(idOf("Home page shows welcome copy, featured products and prices")).toBe(firstId("Home page shows welcome copy, featured products and search boxes"));
        expect(idOf("Shop dropdown lists all six product categories")).toBe(firstId("Shop dropdown opens and lists all product categories"));
        expect(idOf("Create a new account and sign in with it")).toBe(firstId("Create a new account with valid data and keep the session across a reload"));
        expect(idOf("Sign-up creates an account with valid details")).toBe(firstId("Sign up with a valid form creates an account and signs the user in"));
        expect(idOf("Sign-up rejects missing, malformed and mismatched fields")).toBe(firstId("Sign-up rejects a mismatched password confirmation"));
        expect(idOf("Apply a discount code to the cart and remove it again")).toBe(firstId("Cart applies a discount code and updates the totals"));
    });

    it("adds only what is new, so the count is honest: 13 written, 5 new (was 13 new)", () => {
        const second = merged.runs.find((r) => r.jobId === "job-2")!;
        expect(merged.written.get("job-2")).toBe(13);
        expect(second.addedCases).toBe(5);
        const added = merged.cases.slice(live.run1.length).map((c) => c.title);
        expect(added).toEqual(["Complete two-step sign-in with the emailed code", "Remove an item from the cart", "Search from an order detail page returns catalogue results", "Search from the live updates page returns catalogue results", "Apply, verify and remove a discount code in the cart"]);
        expect(merged.cases).toHaveLength(live.run1.length + 5);
    });

    it("never matches across pages, across requirements, or a failure case with a success case", () => {
        const signIn = byTitle("Sign in with email and password");
        const wrong = byTitle("Sign in with a wrong password shows an error message");
        // The same words, but one is about a failure.
        expect(caseSimilarity(signIn, { ...signIn, title: "Sign in with email and a wrong password" })).toBe(0);
        expect(caseSimilarity(signIn, wrong)).toBe(0);
        // Titles alone (planned ideas without steps or checks) are too few words to call the same case.
        const idea = (title: string) => ({ title, steps: [], expected: [], page: "/" });
        expect(caseSimilarity(idea("Search for a product"), idea("Browse the products"))).toBe(0);
        const other = mergeCaseRuns([run("job-1", [byTitle("Cart applies a discount code and updates the totals")], "REQ-1"), run("job-2", [byTitle("Apply a discount code to the cart and remove it again")], "REQ-2")]);
        expect(other.cases).toHaveLength(2);
        const moved = mergeCaseRuns([run("job-1", [byTitle("Cart applies a discount code and updates the totals")]), run("job-2", [{ ...byTitle("Apply a discount code to the cart and remove it again"), page: "/checkout" }])]);
        expect(moved.cases).toHaveLength(2);
    });

    it("words are stemmed as the requirement index stems them, so another ending is the same word (P2-#8)", () => {
        const one = (address: string) => ({ title: `Add a shipping ${address}`, steps: [{ action: `Fill in the ${address} form`, expected: `The ${address} is listed` }], expected: [], page: "/account" });
        expect(caseSimilarity(one("address"), one("addresses"))).toBe(1);
    });

    it("the thresholds sit between the live pairs and the closest non-pairs", () => {
        const s = (a: string, b: string) => caseSimilarity(byTitle(a), byTitle(b));
        // The lowest real same-page pair of the fixture, and two cases of one page that are not the same.
        expect(s("Sign-up rejects missing, malformed and mismatched fields", "Sign-up rejects a mismatched password confirmation")).toBeGreaterThanOrEqual(SAME_PAGE_MATCH);
        expect(s("Complete two-step sign-in with the emailed code", "Sign in with email and password")).toBeLessThan(SAME_PAGE_MATCH);
        expect(s("Search from an order detail page returns catalogue results", "Search from the live updates page returns catalogue results")).toBeGreaterThanOrEqual(OTHER_PAGE_MATCH);
        expect(s("Sign in with an empty email and password is rejected", "Sign-up rejects a mismatched password confirmation")).toBeLessThan(OTHER_PAGE_MATCH);
    });
});

describe("one run plans a shared part once (planner, written cases only)", () => {
    const model: AppModel = {
        url: "https://shop.test", origin: "https://shop.test", siteType: "ecommerce", purpose: "Shop", features: ["cart"],
        pages: [{ url: "https://shop.test/cart", path: "/cart", title: "Cart", type: "content", depth: 1, status: 200, headings: [], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] }],
        navigation: [], apis: [], journeys: [], externalDependencies: [], documentedTestCases: [], authentication: { required: false, mechanisms: [], loggedIn: false },
        stats: { pagesVisited: 1, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
    };
    const ideas = ["Search from an order detail page returns catalogue results", "Search from the live updates page returns catalogue results", "Apply a discount code to the cart and remove it again", "Apply, verify and remove a discount code in the cart", "Remove an item from the cart"].map((t) => {
        const c = byTitle(t);
        return { title: c.title, description: c.title, category: "Shop", startPath: c.page, expectedResults: c.expected, caseSteps: c.steps };
    });
    const plan = async (writtenCases: boolean) => {
        const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: (async () => PlanSchema.parse({ scenarios: ideas })) as LlmClient["object"] } as LlmClient;
        const ctx: EngineContext = { config: loadConfig({}), llm, emit: () => {} };
        return (await planScenarios(ctx, model, { maxScenarios: 10, hasCredentials: true, writtenCases })).map((s) => s.title);
    };

    it("keeps the first of the header search and of the discount code planned from two pages", async () => {
        expect(await plan(true)).toEqual(["Search from an order detail page returns catalogue results", "Apply a discount code to the cart and remove it again", "Remove an item from the cart"]);
    });

    it("an ordinary exploration keeps them all (its tests run per page)", async () => {
        expect(await plan(false)).toHaveLength(5);
    });
});
