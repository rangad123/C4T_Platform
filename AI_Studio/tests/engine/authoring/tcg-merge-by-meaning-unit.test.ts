/**
 * Test Case Generation, owner 2027-01-01: a re-run never replaces a case with a reworded one; both stay and alike ones are marked "May be
 * the same" (this reverses "merge by meaning" of 2026-11-29, whose numbers stay as given). One run that plans a shared part (header
 * search, discount code) again from another page keeps both as well, the repeat last. The cases are the MM-LIVE practice store's own, as the AI wrote them in two runs of
 * one project (tests/fixtures/tcg-reworded-runs.json): the second run reworded nearly every title.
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

describe("a re-run keeps the earlier cases", () => {
    const merged = mergeCaseRuns([run("job-1", live.run1), run("job-2", live.run2)]);
    const idOf = (title: string) => merged.byRun.get("job-2")!.cases[live.run2.findIndex((c) => c.title === title)];
    const firstId = (title: string) => `TC-${String(live.run1.findIndex((c) => c.title === title) + 1).padStart(3, "0")}`;
    const alike = (id: string | undefined) => merged.cases.find((c) => c.id === id)!.maybeSame ?? [];

    it("loses none: every case of both runs is listed with its own title and steps", () => {
        expect(merged.cases.map((c) => c.title).sort()).toEqual([...live.run1, ...live.run2].map((c) => c.title).sort());
        for (const c of live.run1) expect(merged.cases.find((m) => m.id === firstId(c.title))).toMatchObject({ title: c.title, steps: c.steps });
        const second = merged.runs.find((r) => r.jobId === "job-2")!;
        expect([merged.written.get("job-2"), second.addedCases]).toEqual([13, 13]);
    });

    it("a different check in like words does not take an earlier case's place (an empty title, then one of 121 characters)", () => {
        const edit = (title: string, text: string): Live => ({ title, page: "/notes/4", steps: [{ action: "Open the note and choose Edit", expected: "The form shows" }, { action: text, expected: "The note is refused and not saved" }], expected: ["The note keeps its title"] }) as Live;
        const o = mergeCaseRuns([run("job-1", [edit("Editing a note with an empty title is refused", "Clear the title and save")]), run("job-2", [edit("Editing a note to a 121-character title is refused", "Type a title of 121 characters and save")])]);
        expect(o.cases.map((c) => [c.id, c.title])).toEqual([["TC-001", "Editing a note with an empty title is refused"], ["TC-001-2", "Editing a note to a 121-character title is refused"]]);
    });

    it("moves no number given before: a reworded case is numbered after the earlier one, a new one takes the next number", () => {
        expect(idOf("Login fails with an incorrect password")).toBe(`${firstId("Login fails with an incorrect password or unknown email")}-2`);
        expect(idOf("Apply a discount code to the cart and remove it again")).toBe(`${firstId("Cart applies a discount code and updates the totals")}-2`);
        // The five that had new numbers under the old rule keep exactly those.
        expect(merged.cases.filter((c) => /^TC-0(13|14|15|16|17)$/.test(c.id)).map((c) => c.title)).toEqual(["Complete two-step sign-in with the emailed code", "Remove an item from the cart", "Search from an order detail page returns catalogue results", "Search from the live updates page returns catalogue results", "Apply, verify and remove a discount code in the cart"]);
    });

    it("the same case written again is one case, also when it was the reworded one, and a third run adds its own wording", () => {
        const third = mergeCaseRuns([run("job-1", live.run1), run("job-2", live.run2), run("job-3", live.run2)]);
        expect(third.runs[0]!.addedCases).toBe(0);
        expect(third.cases.map((c) => c.id)).toEqual(merged.cases.map((c) => c.id));
        const again = { ...byTitle("Shop dropdown lists all six product categories"), title: "Shop dropdown shows the six product categories" };
        expect(mergeCaseRuns([run("job-1", live.run1), run("job-2", live.run2), run("job-3", [again])]).cases.at(-1)).toMatchObject({ id: "TC-006-3", title: again.title });
    });

    it("marks both of two alike cases, each with the other's number, and not a pair that only shares a page", () => {
        const pair = (a: string, b: string) => {
            expect(alike(firstId(a))).toEqual([idOf(b)]);
            expect(alike(idOf(b))).toEqual([firstId(a)]);
        };
        pair("Home page shows welcome copy, featured products and search boxes", "Home page shows welcome copy, featured products and prices");
        pair("Shop dropdown opens and lists all product categories", "Shop dropdown lists all six product categories");
        pair("Sign up with a valid form creates an account and signs the user in", "Sign-up creates an account with valid details");
        expect(alike(idOf("Complete two-step sign-in with the emailed code"))).toEqual([]);
        expect(alike(idOf("Remove an item from the cart"))).toEqual([]);
    });

    it("marks two near-copies of one run, but not two that differ by a word on both sides (Alice and Bob)", () => {
        const one = (title: string, who = "the customer"): Live => ({ title, page: "/login", steps: [{ action: `Sign in as ${who} and open the order history`, expected: "The order history of that person shows" }, { action: "Read every order number", expected: "Only their own orders are listed" }], expected: ["No order of another person is listed"] }) as Live;
        const marks = (...cases: Live[]) => mergeCaseRuns([run("job-1", cases)]).cases.map((c) => c.maybeSame ?? []);
        expect(marks(one("Order history lists a customer's own orders"), one("Order history lists only a customer's own orders"))).toEqual([["TC-002"], ["TC-001"]]);
        expect(marks(one("Alice's order history does not list Bob's order", "Alice"), one("Bob's order history does not list Alice's order", "Bob"))).toEqual([[], []]);
        expect(marks(one("Sign in with a wrong password is refused"), one("Sign in with an unknown email is refused"))).toEqual([[], []]);
    });

    it("marks what one run wrote again from another page, each repeat with the first, and only for the same requirement", () => {
        const search = (page: string): Live => ({ ...byTitle("Search from the live updates page returns catalogue results"), title: `Search from ${page} returns catalogue results`, page });
        const pages = [search("/orders"), search("/live"), search("/cart")];
        expect(mergeCaseRuns([run("job-1", pages)]).cases.map((c) => c.maybeSame)).toEqual([["TC-002", "TC-003"], ["TC-001"], ["TC-001"]]);
        const two = run("job-1", [search("/orders")], "REQ-1");
        two.part.cases.push(...run("job-1", [search("/live")], "REQ-2").part.cases);
        expect(mergeCaseRuns([two]).cases.map((c) => c.maybeSame)).toEqual([undefined, undefined]);
    });

    it("never numbers or marks across pages of two runs, or a failure case with a success case", () => {
        const signIn = byTitle("Sign in with email and password");
        const wrong = byTitle("Sign in with a wrong password shows an error message");
        // The same words, but one is about a failure.
        expect(caseSimilarity(signIn, { ...signIn, title: "Sign in with email and a wrong password" })).toBe(0);
        expect(caseSimilarity(signIn, wrong)).toBe(0);
        // Titles alone (planned ideas without steps or checks) are too few words to call the same case.
        const idea = (title: string) => ({ title, steps: [], expected: [], page: "/" });
        expect(caseSimilarity(idea("Search for a product"), idea("Browse the products"))).toBe(0);
        const other = mergeCaseRuns([run("job-1", [byTitle("Cart applies a discount code and updates the totals")], "REQ-1"), run("job-2", [byTitle("Apply a discount code to the cart and remove it again")], "REQ-2")]);
        expect(other.cases.map((c) => c.id)).toEqual(["TC-001", "TC-002"]);
        const moved = mergeCaseRuns([run("job-1", [byTitle("Cart applies a discount code and updates the totals")]), run("job-2", [{ ...byTitle("Apply a discount code to the cart and remove it again"), page: "/checkout" }])]);
        expect(moved.cases.map((c) => [c.id, c.maybeSame])).toEqual([["TC-001", undefined], ["TC-002", undefined]]);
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

describe("one run plans a shared part again from another page (planner, written cases only)", () => {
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
    const plan = async (writtenCases: boolean, maxScenarios = 10) => {
        const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: (async () => PlanSchema.parse({ scenarios: ideas })) as LlmClient["object"] } as LlmClient;
        const ctx: EngineContext = { config: loadConfig({}), llm, emit: () => {} };
        return (await planScenarios(ctx, model, { maxScenarios, hasCredentials: true, writtenCases })).map((s) => s.title);
    };

    const firsts = ["Search from an order detail page returns catalogue results", "Apply a discount code to the cart and remove it again", "Remove an item from the cart"];

    it("keeps the header search and the discount code of both pages, the repeats after every other idea", async () => {
        expect(await plan(true)).toEqual([...firsts, "Search from the live updates page returns catalogue results", "Apply, verify and remove a discount code in the cart"]);
    });

    it("a repeat takes no other idea's place when the plan is full", async () => {
        expect(await plan(true, 3)).toEqual(firsts);
    });

    it("an ordinary exploration keeps them all (its tests run per page)", async () => {
        expect(await plan(false)).toHaveLength(5);
    });
});
