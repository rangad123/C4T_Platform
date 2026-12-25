/**
 * Round 8, generation lane, without a browser or a real model:
 *   - a written case's buttons named "Check out", "Confirm", "See ..." are not read as its expected results, so its own checks are kept;
 *   - a web repair that drops one of two checks citing the same source is refused, as an API repair is;
 *   - the planner's coverage-gap pass asks again for a requirement a scenario lists but none of its expected results checks;
 *   - repairs of a test that makes records replay it with a run tag of its own: the tag it was written with already registered its
 *     sign-up, so the replay met "already registered" and looked for the missing button on the wrong page; an AI repair's replay also
 *     gets the test's own values, so a {{name}} in a replayed step is typed as the test types it.
 * The browser session and the step runner are stand-ins (vi.mock) over a tiny in-memory shop; the AI test writer is a stand-in too.
 */
import { describe, expect, it, vi } from "vitest";

type El = { key: number; tag: string; role: string | null; name: string; text: string; ownsText: boolean; label: string | null };
const app = vi.hoisted(() => ({ registered: new Set<string>(), screen: "signup", email: "", typed: [] as string[], prefix: [] as unknown[], resumeData: undefined as Record<string, string> | undefined }));
const screens: Record<string, El[]> = {
    signup: [
        { key: 1, tag: "input", role: "textbox", name: "Email", text: "", ownsText: false, label: "Email" },
        { key: 2, tag: "button", role: "button", name: "Create account", text: "Create account", ownsText: true, label: null },
    ],
    error: [
        { key: 1, tag: "input", role: "textbox", name: "Email", text: "", ownsText: false, label: "Email" },
        { key: 2, tag: "button", role: "button", name: "Create account", text: "Create account", ownsText: true, label: null },
        { key: 3, tag: "p", role: null, name: "", text: "This email is already registered", ownsText: true, label: null },
    ],
    // The shop renamed its "Add to cart" button.
    shop: [
        { key: 4, tag: "button", role: "button", name: "Add to basket", text: "Add to basket", ownsText: true, label: null },
        { key: 5, tag: "a", role: "link", name: "Sign out", text: "Sign out", ownsText: true, label: null },
    ],
};
const candidates = () => screens[app.screen]!.map((e) => ({ testId: null, placeholder: null, id: null, classes: [], nameAttr: null, type: null, container: "", disabled: false, ...e }));
type L = { by: string; role?: string; value?: string; exact?: boolean };
const matching = (l: L) => screens[app.screen]!.filter((e) => (l.by === "role" ? e.role === l.role && (l.exact ? e.name === l.value : e.name.includes(l.value ?? "")) : l.by === "label" ? e.label === l.value : l.by === "text" ? e.text === l.value : false));

vi.mock("../../../src/engine/discovery/browser.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/discovery/browser.js")>()),
    BrowserSession: { launch: async () => ({ page: { setDefaultTimeout: () => undefined, evaluate: async () => candidates() }, close: async () => undefined }) },
    settle: async () => undefined,
}));
vi.mock("../../../src/engine/web/interpreter.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/web/interpreter.js")>()),
    locate: (_page: unknown, l: L) => ({ count: async () => matching(l).length, getAttribute: async () => String(matching(l)[0]?.key) }),
    executeStep: async (_page: unknown, step: { action: string; value?: string; locator?: L }) => {
        if (step.action === "navigate") app.screen = "signup";
        else if (step.action === "fill") app.typed.push((app.email = step.value ?? ""));
        else if (step.action === "click") {
            if (!matching(step.locator!).length) throw new Error("element(s) not found");
            if (step.locator!.value === "Create account") {
                if (app.registered.has(app.email)) app.screen = "error";
                else {
                    app.registered.add(app.email);
                    app.screen = "shop";
                }
            }
        }
    },
}));
vi.mock("../../../src/engine/web/author.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/web/author.js")>()),
    authorWebSpec: async (input: { resume?: { prefix: unknown[]; testData?: Record<string, string> } }) => {
        app.prefix = input.resume?.prefix ?? [];
        app.resumeData = input.resume?.testData;
        return { status: "complete", steps: [...app.prefix, { action: "click", locator: { by: "role", role: "button", value: "Add to basket", exact: true } }], testData: {}, explanation: "re-written" };
    },
}));

import { loadConfig } from "../../../src/config.js";
import { expectedOf } from "../../../src/engine/authoring/describe.js";
import { runTagOf } from "../../../src/engine/cleanup/helper.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { findDeterministicFixes } from "../../../src/engine/healing/deterministic.js";
import { proposeHeal, replayOf } from "../../../src/engine/healing/heal.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { planScenarios, requirementsCoverage } from "../../../src/engine/planning/planner.js";
import { ScenarioSchema, type Step, type TestSpec } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { repairWeb, weakensWebTest } from "../../../src/engine/validation/repair.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { caseDescription } from "../../../src/platform/cases/scripts.js";

describe("a written case's expected results", () => {
    it("are what it says should be true, not the buttons its steps click", () => {
        const text = caseDescription({
            title: "Place an order",
            page: "/cart",
            steps: [
                { action: "Click Check out", expected: "" },
                { action: "Fill the address form", expected: "" },
                { action: "Click Confirm order", expected: "" },
                { action: "Click See order details", expected: "" },
                { action: "Select Expected delivery date tomorrow", expected: "" },
                { action: "Press the Verify button", expected: "" },
            ],
            expected: "The order number is shown\nThe total is $20.00\nA confirmation email is listed",
        });
        expect(expectedOf(text)).toEqual(["The order number is shown", "The total is $20.00", "A confirmation email is listed"]);
        // A sentence a person wrote keeps its check after the button it names.
        expect(expectedOf("Open /cart, click Confirm and check that the order number shows")).toEqual(["The order number shows"]);
    });
});

describe("a web repair keeps every sourced check", () => {
    it("refuses one that drops one of two checks with the same source", () => {
        const cartTotal = { action: "assert", check: "text", locator: { by: "testId", value: "cart-total" }, expected: "$25.00", source: "expected:1" } as Step;
        const payTotal = { action: "assert", check: "text", locator: { by: "testId", value: "pay-total" }, expected: "$25.00", source: "expected:1" } as Step;
        const steps = [{ action: "navigate", url: "/cart" }, cartTotal, { action: "click", locator: { by: "role", role: "button", value: "Checkout", exact: true } }, payTotal] as Step[];
        const original = { testId: "WEB-001", kind: "web", steps, testData: {} } as unknown as TestSpec;
        expect(weakensWebTest(original, steps)).toBeUndefined();
        expect(weakensWebTest(original, steps.slice(0, 3))).toMatch(/expected:1 was removed/);
    });
});

describe("the planner's coverage-gap pass", () => {
    it("asks again for a requirement a scenario lists but checks nothing of", async () => {
        const page = { url: "http://shop.test/login", path: "/login", title: "Sign in", type: "auth", depth: 1, status: 200, headings: ["Sign in"], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] };
        const model = {
            url: "http://shop.test", origin: "http://shop.test", siteType: "ecommerce", purpose: "Shop", features: [], pages: [page], navigation: [], apis: [], journeys: [], externalDependencies: [], documentedTestCases: [],
            authentication: { required: true, mechanisms: [], loggedIn: false }, stats: { pagesVisited: 1, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
        } as unknown as AppModel;
        const reqs = [
            { id: "R1", text: "Signing in with a wrong password shows an error.", kind: "functional" as const },
            { id: "R2", text: "An account is locked for 15 minutes after 5 failed sign-ins.", kind: "functional" as const },
        ];
        const scenario = (title: string, requirements: string[], expected: string) => ({ title, description: title, category: "Authentication", type: "functional", priority: "high", startPath: "/login", preconditions: [], expectedResults: [expected], requiresAuth: false, requiredData: [], requirements });
        const prompts: string[] = [];
        const llm = {
            modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "",
            object: (async ({ prompt }: { prompt: string }) => {
                prompts.push(prompt);
                if (!prompt.includes("Already covered by the plan")) return { scenarios: [scenario("Sign-in fails with a wrong password", ["R1", "R2"], 'The error "Wrong password" shows (requirement R1)')] };
                return { scenarios: prompt.includes("[R2]") ? [scenario("Account locks after five failed sign-ins", ["R2"], 'The message "Locked for 15 minutes" shows (requirement R2)')] : [] };
            }) as LlmClient["object"],
        } as LlmClient;
        const ctx: EngineContext = { config: loadConfig({ CONCURRENCY: "1" }), llm, emit: () => undefined };
        const planned = await planScenarios(ctx, model, { maxScenarios: 10, hasCredentials: false, requirements: reqs });
        expect(prompts.some((p) => p.includes("Already covered by the plan") && p.includes("[R2]"))).toBe(true);
        expect(requirementsCoverage(reqs, planned).covered).toEqual(["R1", "R2"]);
    });
});

/** A test that signed up (with the tag it was written with) and then adds to the cart: the shop renamed "Add to cart". */
const TAG = "qa1x2y";
const EMAIL = `ada.lovelace.${TAG}.1@example.test`;
const addToCart = { by: "role", role: "button", value: "Add to cart", exact: true } as const;
const signUpThenAdd = {
    testId: "WEB-007", title: "Sign up and add to the cart", description: "", kind: "web", type: "functional", category: "Cart", priority: "high", tags: [], expectedResults: ["The cart has one item"],
    source: { origin: "browser-agent", scenarioId: "S-001" }, testData: { runTag: TAG },
    steps: [
        { action: "navigate", url: "/signup", description: "Open /signup" },
        { action: "fill", locator: { by: "label", value: "Email" }, value: EMAIL, description: "Fill Email" },
        { action: "click", locator: { by: "role", role: "button", value: "Create account", exact: true }, description: "Click Create account" },
        { action: "click", locator: addToCart, description: "Click Add to cart" },
    ],
} as unknown as TestSpec;
const failedAtAdd = { testId: "WEB-007", status: "failed", durationMs: 1, failedStepIndex: 3, steps: [{ index: 3, title: "4. Click Add to cart", status: "failed", error: "Error: locator.click: Timeout 6000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Add to cart', exact: true })" }], artifacts: [], responses: [] } as unknown as ScriptRun;
/** The app as the run found it: the address the test was written with is registered already. */
const freshApp = () => {
    app.registered = new Set([EMAIL]);
    app.screen = "signup";
    app.typed = [];
};
const renamed = { by: "role", role: "button", value: "Add to basket", exact: true };

describe("a repair of a test that makes records", () => {
    it("suggests the renamed button: the replay signs up with a tag of its own", async () => {
        freshApp();
        const heal = await proposeHeal({ browser: {} as never, baseUrl: "http://shop.test", spec: signUpThenAdd, run: failedAtAdd });
        expect(heal).toMatchObject({ status: "proposed", proposal: { stepIndex: 3, oldLocator: addToCart, newLocator: renamed } });
        expect(app.typed).toHaveLength(1);
        expect(app.typed[0]).not.toBe(EMAIL);
    });

    it("finds the fix without AI the same way", async () => {
        freshApp();
        const found = await findDeterministicFixes({ browser: {} as never, baseUrl: "http://shop.test", spec: signUpThenAdd, run: failedAtAdd });
        expect(found).toMatchObject({ status: "found", oldLocator: addToCart, fixes: [{ oldLocator: addToCart, newLocator: renamed }] });
    });

    it("re-writes it with the AI on a tag of its own, and the repaired test types the tag it carries", async () => {
        freshApp();
        const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: (async () => ({ category: "locator", fixable: true, reason: "The button was renamed." })) as LlmClient["object"] } as LlmClient;
        const ctx: EngineContext = { config: loadConfig({}), llm, emit: () => undefined };
        const scenario = ScenarioSchema.parse({ scenarioId: "S-001", title: "Sign up and add to the cart", description: "", category: "Cart", expectedResults: ["The cart has one item"] });
        const spec = { ...signUpThenAdd, testData: { ...signUpThenAdd.testData, coupon: "SAVE10" } } as TestSpec;
        const r = await repairWeb({ ctx, browser: {} as never, baseUrl: "http://shop.test", model: {} as AppModel, scenario, spec, run: failedAtAdd });
        expect(r.verdict).toBe("fixed");
        expect(JSON.stringify(app.prefix)).not.toContain(TAG);
        const tag = runTagOf(r.spec!)!;
        expect(tag).not.toBe(TAG);
        expect(JSON.stringify(r.spec!.steps)).toContain(tag);
        expect(JSON.stringify(r.spec!.steps)).not.toContain(TAG);
        // The replayed steps get the test's own values ({{coupon}}), with the replay's tag.
        expect(app.resumeData).toEqual({ runTag: tag, coupon: "SAVE10" });
    });

    it("writes an element found with the replay's tag back with the test's own", () => {
        const { spec, back } = replayOf(signUpThenAdd);
        const fresh = runTagOf(spec)!;
        expect(fresh).not.toBe(TAG);
        expect(back({ by: "text", value: `Course ${fresh} 1` })).toEqual({ by: "text", value: `Course ${TAG} 1` });
        expect(replayOf({ ...signUpThenAdd, testData: {} }).spec.steps).toEqual(signUpThenAdd.steps);
    });
});
