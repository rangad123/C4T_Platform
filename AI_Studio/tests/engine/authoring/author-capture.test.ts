/**
 * A failing check tied to a stated expectation is kept (scripted model double, never a real model, against a local fixture):
 * an assert that cites a source (a rule given to the scenario, or `expected:<n>` for its n-th expected result) and fails is remembered,
 * and when the agent then finishes with "defect" it becomes the saved test's last step, so the saved test fails on the app with the bug
 * and passes on the app without it. Without such a check the defect is "observed only". A source the scenario was not given is
 * refused and nothing is recorded; a failing assert without a source stays unrecorded, as before. `expected:<n>` is stated only when that
 * expected result is tied to a stated source (an objective scenario, or one that cites a rule given to it): a failing check of a planner's
 * own expected result leaves the defect observed only (queue row 172).
 */
import http from "node:http";
import { MockLanguageModelV3 } from "ai/test";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import { BrowserSession, launchChromium, settle } from "../../../src/engine/discovery/browser.js";
import type { KnowledgeRule } from "../../../src/engine/planning/planner.js";
import { ScenarioSchema, TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { executeStep, runtimeData } from "../../../src/engine/web/interpreter.js";
import { authorWebSpec, pruneByReplay, toSpec } from "../../../src/engine/web/author.js";

const PORT = 9800;
const BASE = `http://127.0.0.1:${PORT}`;
/** The seeded app shows a wrong total (10 + 15 = 30); the fixed one the right one. */
let seeded = true;
/** /qty shows its quantity form while open: the authoring session saw it, a later fresh browser does not (state the session left). */
let qtyOpen = true;
/** /build offers "Add lamp" while open (the authoring session); a later replay on the same app does not get it (paid-shop-1 WEB-065). */
let buildOpen = true;
let server: http.Server;
let browser: Browser;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        // /recalc shows the wrong total until "Recalculate" is pressed.
        if (req.url === "/qty") return void res.end(qtyOpen ? `<!doctype html><title>Cart</title><h1>Cart</h1><label>Quantity <input aria-label="Quantity"></label><button onclick="document.querySelector('#msg').textContent='Quantity must be at most 99'">Update</button><p id="msg" role="alert"></p>` : `<!doctype html><title>Cart</title><h1>Cart</h1><p>Your cart is empty</p><p id="msg" role="alert"></p>`);
        if (req.url === "/build") return void res.end(`<!doctype html><title>Cart</title><h1>Cart</h1><p>Subtotal: <output aria-label="Subtotal">$0.00</output></p>${buildOpen ? `<button onclick="document.querySelector('output').textContent='$47.00'">Add lamp</button>` : ""}`);
        if (req.url === "/recalc") return void res.end(`<!doctype html><title>Cart</title><h1>Cart</h1><p>Total: <output aria-label="Total">$30.00</output></p><button onclick="document.querySelector('output').textContent='$25.00'">Recalculate</button>`);
        res.end(`<!doctype html><title>Cart</title><h1>Cart</h1><ul><li>Mug $10.00</li><li>Plate $15.00</li></ul><p>Total: <output id="total" aria-label="Total">${seeded ? "$30.00" : "$25.00"}</output></p>`);
    });
    await new Promise<void>((r) => server.listen(PORT, "127.0.0.1", r));
    browser = await launchChromium(true);
}, 30_000);
afterAll(async () => {
    await browser?.close();
    server?.close();
});

/** `then` runs when the model makes this call (before the tool runs). */
type Call = { tool: string; input: Record<string, unknown>; then?: () => void };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
function scripted(calls: Call[]) {
    let i = 0;
    return new MockLanguageModelV3({
        doGenerate: async () => {
            const next = calls[i++];
            next?.then?.();
            if (!next) return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] };
            return { content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: next.tool, input: JSON.stringify(next.input) }], finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] };
        },
    });
}
/** The defect verdict reviews answer "yes" (a real bug), so the outcome stays a defect. */
const ctxFor = (model: MockLanguageModelV3): EngineContext => ({
    config: loadConfig({}),
    emit: () => undefined,
    llm: { modelName: "scripted", model, usage: { inputTokens: 0, outputTokens: 0 }, object: async () => ({}) as never, text: async () => "yes" },
});
const emptyModel: AppModel = {
    url: BASE, origin: BASE, siteType: "ecommerce", purpose: "demo", features: [], pages: [], navigation: [], apis: [], journeys: [],
    authentication: { required: false, mechanisms: [], loggedIn: false }, externalDependencies: [], documentedTestCases: [],
    stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
};
const scenario = ScenarioSchema.parse({ scenarioId: "S-CART", title: "Cart total", description: "The cart adds up its lines", category: "Cart", startPath: "/cart", expectedResults: ["The cart page is shown", "The total is $25.00"] });
const RULE: KnowledgeRule = { ref: "R-TOTAL", kind: "constraint" as KnowledgeRule["kind"], description: "The total is the sum of the line prices", expected: "Total = sum of lines", explicitness: "explicit", status: "unverified", workflows: [] };
const totalLocator = { by: "role", role: "status", value: "Total" };
const heading: Call = { tool: "assert", input: { check: "visible", target: { by: "role", role: "heading", value: "Cart" }, source: "expected:1" } };
const finishDefect: Call = { tool: "finish", input: { result: "defect", explanation: "The total shows $30.00, not $25.00" } };

/** Replays saved steps in a fresh browser, as a saved test runs: true when every step passed. */
async function replays(steps: Step[]): Promise<boolean> {
    const session = await BrowserSession.launch(browser, { startUrl: BASE });
    session.page.setDefaultTimeout(3_000);
    try {
        const data = runtimeData({});
        for (const step of steps) {
            await executeStep(session.page, step, data, BASE, 3_000);
            await settle(session.page, 500);
        }
        return true;
    } catch {
        return false;
    } finally {
        await session.close();
    }
}

describe("authoring keeps a failing sourced check", () => {
    it("ends the defect test with the failing sourced assert, which fails on the seeded app and passes on the fixed one", async () => {
        seeded = true;
        const actions: Array<{ tool: string; ok: boolean; observation: string }> = [];
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([heading, { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "R-TOTAL" } }, finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario, rules: [RULE], onAction: (a) => actions.push(a),
        });
        expect(out.status).toBe("defect");
        expect(out).toMatchObject({ capture: "captured" });
        const last = out.steps.at(-1)!;
        expect(last).toMatchObject({ action: "assert", check: "exactText", expected: "$25.00", source: "R-TOTAL" });
        expect(out.steps.filter((s) => s.action === "assert")).toHaveLength(2);
        // What the app showed instead is kept with the check (masked, one line).
        expect(out.status === "defect" && out.capturedCheck).toMatchObject({ source: "R-TOTAL", observed: expect.stringContaining("$30.00") });

        const spec = TestSpecSchema.parse(toSpec(scenario, out, "WEB-900"));
        expect(spec.steps.at(-1)).toMatchObject({ source: "R-TOTAL" });
        expect(await replays(spec.steps)).toBe(false);
        seeded = false;
        expect(await replays(spec.steps)).toBe(true);
        seeded = true;
    }, 90_000);

    it("captures with expected:<n> when that expected result cites a rule given to the scenario", async () => {
        const tied = { ...scenario, expectedResults: ["The cart page is shown", "The total is $25.00 (source: R-TOTAL)"] };
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([heading, { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "expected:2" } }, finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario: tied, rules: [RULE],
        });
        expect(out).toMatchObject({ status: "defect", capture: "captured", capturedCheck: { source: "expected:2" } });
        expect(out.steps.at(-1)).toMatchObject({ check: "exactText", source: "expected:2" });
        expect(out.steps[1]).toMatchObject({ check: "visible", source: "expected:1" });
    }, 90_000);

    it("captures with expected:<n> when that expected result names a requirement of the job the scenario covers; not without the job's ids", async () => {
        const tied = { ...scenario, requirements: ["REQ-7"], expectedResults: ["The cart page is shown", "The total is $25.00 (REQ-7)"] };
        const steps = () => [heading, { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "expected:2" } }, finishDefect];
        const out = await authorWebSpec({ ctx: ctxFor(scripted(steps())), browser, baseUrl: BASE, model: emptyModel, scenario: tied, requirementIds: ["REQ-7"] });
        expect(out).toMatchObject({ status: "defect", capture: "captured", capturedCheck: { source: "expected:2" } });
        expect(out.steps.at(-1)).toMatchObject({ check: "exactText", source: "expected:2" });
        const claimed = await authorWebSpec({ ctx: ctxFor(scripted(steps())), browser, baseUrl: BASE, model: emptyModel, scenario: tied });
        expect(claimed).toMatchObject({ status: "defect", capture: "observed_only" });
    }, 90_000);

    it("captures with expected:<n> of an objective scenario (its expected result cites its source)", async () => {
        const objective = { ...scenario, expectedResults: ["The total is $25.00 (source: R-TOTAL)"], objective: { id: "obj-total", kind: "rule" as const, source: "R-TOTAL", operator: "as_stated" } };
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([{ tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "expected:1" } }, finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario: objective,
        });
        expect(out).toMatchObject({ status: "defect", capture: "captured", capturedCheck: { source: "expected:1" } });
        expect(out.steps.at(-1)).toMatchObject({ check: "exactText", source: "expected:1" });
    }, 90_000);

    it("a failing check of the planner's own expected result is not captured: observed only, the check is not kept", async () => {
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([heading, { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "expected:2" } }, finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario, rules: [RULE],
        });
        expect(out).toMatchObject({ status: "defect", capture: "observed_only" });
        expect(out).not.toHaveProperty("capturedCheck");
        // The passing check of expected:1 stays; the failing check of the planner's own expected result 2 is not the test's last step.
        expect(out.steps.map((s) => s.action)).toEqual(["navigate", "assert"]);
        expect(out.steps[1]).toMatchObject({ check: "visible", source: "expected:1" });
    }, 90_000);

    it("a stated failing check before an unstated one is the one kept", async () => {
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([
                heading,
                { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "R-TOTAL" } },
                { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$24.00", source: "expected:2" } },
                finishDefect,
            ])),
            browser, baseUrl: BASE, model: emptyModel, scenario, rules: [RULE],
        });
        expect(out).toMatchObject({ status: "defect", capture: "captured", capturedCheck: { source: "R-TOTAL" } });
        expect(out.steps.at(-1)).toMatchObject({ check: "exactText", expected: "$25.00", source: "R-TOTAL" });
    }, 90_000);

    it("refuses a source the scenario was not given, with a sentence, and records nothing", async () => {
        const actions: Array<{ tool: string; ok: boolean; observation: string }> = [];
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([
                heading,
                { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "R-OTHER" } },
                { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "expected:3" } },
                finishDefect,
            ])),
            browser, baseUrl: BASE, model: emptyModel, scenario, rules: [RULE], onAction: (a) => actions.push(a),
        });
        const refused = actions.filter((a) => a.tool === "assert" && !a.ok);
        expect(refused).toHaveLength(2);
        for (const r of refused) expect(r.observation).toMatch(/^The source .* is not a rule given to this scenario nor one of its expected results/);
        expect(out).toMatchObject({ status: "defect", capture: "observed_only" });
        expect(out.steps.map((s) => s.action)).toEqual(["navigate", "assert"]);
    }, 90_000);

    it("keeps a failing assert without a source unrecorded, and the defect is observed only", async () => {
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([heading, { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00" } }, finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario, rules: [RULE],
        });
        expect(out).toMatchObject({ status: "defect", capture: "observed_only" });
        expect(out.steps.map((s) => s.action)).toEqual(["navigate", "assert"]);
    }, 90_000);

    it("failed, then more actions: the saved defect test ends at the failing check, where it failed", async () => {
        seeded = true;
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([
                heading,
                { tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", source: "R-TOTAL" } },
                // The agent goes on after the check failed: to another page, where it checks something that passes.
                { tool: "navigate", input: { url: "/recalc" } },
                { tool: "assert", input: { check: "visible", target: { by: "role", role: "button", value: "Recalculate" } } },
                finishDefect,
            ])),
            browser, baseUrl: BASE, model: emptyModel, scenario, rules: [RULE],
        });
        expect(out).toMatchObject({ status: "defect", capture: "captured" });
        // The steps after the failing check are dropped: the test is what ran up to the check, then the check.
        expect(out.steps.map((s) => s.action)).toEqual(["navigate", "assert", "assert"]);
        expect(out.steps.at(-1)).toMatchObject({ check: "exactText", expected: "$25.00", source: "R-TOTAL" });
        const spec = TestSpecSchema.parse(toSpec(scenario, out, "WEB-901"));
        expect(await replays(spec.steps)).toBe(false);
        seeded = false;
        expect(await replays(spec.steps)).toBe(true);
        seeded = true;
    }, 90_000);

    // Row 234: the writer cites the requirement id itself ("R-001.b") as the check's source.
    const reqScenario = { ...scenario, requirements: ["R-001.b"], expectedResults: ["The cart page is shown", "The total is $25.00 (requirement R-001.b)"] };
    const failingTotal = (source?: string): Call => ({ tool: "assert", input: { check: "exactText", target: totalLocator, expected: "$25.00", ...(source ? { source } : {}) } });

    it("a requirement id an expected result cites is accepted as that expected result's source, and the failing check is captured", async () => {
        const actions: Array<{ tool: string; ok: boolean; observation: string }> = [];
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([heading, failingTotal("R-001.b"), finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario: reqScenario, requirementIds: ["R-001.b"], onAction: (a) => actions.push(a),
        });
        expect(actions.filter((a) => a.tool === "assert" && /is not a rule given/.test(a.observation))).toEqual([]);
        expect(out).toMatchObject({ status: "defect", capture: "captured", capturedCheck: { source: "expected:2" } });
        expect(out.steps.at(-1)).toMatchObject({ check: "exactText", source: "expected:2" });
        // "requirement 1.1" names it too; an id the job does not have is still refused.
        const numeric = { ...scenario, requirements: ["1.1"], expectedResults: ["The cart page is shown", "The total is $25.00 (requirement 1.1)"] };
        const named = await authorWebSpec({ ctx: ctxFor(scripted([heading, failingTotal("requirement 1.1"), finishDefect])), browser, baseUrl: BASE, model: emptyModel, scenario: numeric, requirementIds: ["1.1"] });
        expect(named).toMatchObject({ status: "defect", capture: "captured", capturedCheck: { source: "expected:2" } });
        const unknown: typeof actions = [];
        await authorWebSpec({ ctx: ctxFor(scripted([heading, failingTotal("R-001.b"), finishDefect])), browser, baseUrl: BASE, model: emptyModel, scenario: reqScenario, onAction: (a) => unknown.push(a) });
        expect(unknown.filter((a) => a.tool === "assert" && /is not a rule given/.test(a.observation))).toHaveLength(1);
    }, 90_000);

    it("a defect reported without its failing check is pushed back once; the check added then is captured", async () => {
        const actions: Array<{ tool: string; ok: boolean; observation: string }> = [];
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([heading, finishDefect, failingTotal("expected:2"), finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario: reqScenario, requirementIds: ["R-001.b"], onAction: (a) => actions.push(a),
        });
        const pushed = actions.filter((a) => a.tool === "finish" && !a.ok);
        expect(pushed).toHaveLength(1);
        expect(pushed[0]!.observation).toMatch(/failing check/);
        expect(out).toMatchObject({ status: "defect", capture: "captured", capturedCheck: { source: "expected:2" } });
    }, 90_000);

    it("pushed back once only: still no failing check, or no step left after the push-back, is observed only (never blocked)", async () => {
        const actions: Array<{ tool: string; ok: boolean; observation: string }> = [];
        const again = await authorWebSpec({
            ctx: ctxFor(scripted([heading, finishDefect, finishDefect])),
            browser, baseUrl: BASE, model: emptyModel, scenario: reqScenario, requirementIds: ["R-001.b"], onAction: (a) => actions.push(a),
        });
        expect(actions.filter((a) => a.tool === "finish" && !a.ok)).toHaveLength(1);
        expect(again).toMatchObject({ status: "defect", capture: "observed_only", explanation: "The total shows $30.00, not $25.00" });
        // The writer stops after the push-back (or its steps run out): the defect it reported stands, observed only.
        const stopped = await authorWebSpec({ ctx: ctxFor(scripted([heading, finishDefect])), browser, baseUrl: BASE, model: emptyModel, scenario: reqScenario, requirementIds: ["R-001.b"] });
        expect(stopped).toMatchObject({ status: "defect", capture: "observed_only" });
        expect(stopped.steps.map((s) => s.action)).toEqual(["navigate", "assert"]);
    }, 90_000);

    it("no push-back when nothing the scenario has is stated: the defect is observed only at once", async () => {
        const actions: Array<{ tool: string; ok: boolean; observation: string }> = [];
        const out = await authorWebSpec({ ctx: ctxFor(scripted([heading, finishDefect])), browser, baseUrl: BASE, model: emptyModel, scenario, onAction: (a) => actions.push(a) });
        expect(actions.filter((a) => a.tool === "finish" && !a.ok)).toEqual([]);
        expect(out).toMatchObject({ status: "defect", capture: "observed_only" });
    }, 90_000);

    it("does not append a sourced check that failed once and then passed", async () => {
        const check = { check: "exactText", target: totalLocator, expected: "$25.00", source: "R-TOTAL" };
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([
                { tool: "assert", input: check },
                { tool: "click", input: { target: { by: "role", role: "button", value: "Recalculate" } } },
                { tool: "assert", input: check },
                { tool: "finish", input: { result: "defect", explanation: "The total was wrong until recalculated" } },
            ])),
            browser, baseUrl: BASE, model: emptyModel, scenario: { ...scenario, startPath: "/recalc" }, rules: [RULE],
        });
        expect(out).toMatchObject({ status: "defect", capture: "observed_only" });
        expect(out.steps.map((s) => s.action)).toEqual(["navigate", "click", "assert"]);
    }, 90_000);
});

describe("stored tests and pruning", () => {
    it("a stored spec and a scenario without the new fields still parse; the new fields parse when present", () => {
        const old = TestSpecSchema.parse({ testId: "WEB-001", title: "Old test", kind: "web", category: "c", source: { origin: "browser-agent" }, steps: [{ action: "assert", check: "visible", locator: { by: "text", value: "x" } }] });
        expect(old.steps[0]).not.toHaveProperty("source");
        const sourced = TestSpecSchema.parse({ ...old, steps: [{ action: "assert", check: "visible", locator: { by: "text", value: "x" }, source: "expected:1" }] });
        expect(sourced.steps[0]).toMatchObject({ source: "expected:1" });
        expect(ScenarioSchema.parse({ scenarioId: "S", title: "t", description: "d", category: "c", expectedResults: ["x"] })).not.toHaveProperty("objective");
        const withObjective = ScenarioSchema.parse({ scenarioId: "S", title: "t", description: "d", category: "c", expectedResults: ["x"], objective: { id: "obj-1", kind: "rule", source: "R-TOTAL", operator: "double-submit" } });
        expect(withObjective.objective).toEqual({ id: "obj-1", kind: "rule", source: "R-TOTAL", operator: "double-submit" });
        expect(() => ScenarioSchema.parse({ scenarioId: "S", title: "t", description: "d", category: "c", expectedResults: ["x"], objective: { id: "obj-1", kind: "nonsense", source: "R" } })).toThrow();
    });

    it("pruneByReplay drops a stale action and keeps the final failing sourced assert", async () => {
        seeded = true;
        const steps = TestSpecSchema.parse({
            testId: "WEB-002", title: "Pruned test", kind: "web", category: "c", source: { origin: "browser-agent" },
            steps: [
                { action: "navigate", url: "/cart" },
                { action: "click", locator: { by: "role", role: "button", value: "Gone already" } },
                { action: "assert", check: "visible", locator: { by: "role", role: "heading", value: "Cart" } },
                { action: "assert", check: "exactText", locator: totalLocator, expected: "$25.00", source: "R-TOTAL" },
            ],
        }).steps;
        const pruned = await pruneByReplay(browser, BASE, steps, undefined, false, undefined, 'expect(locator).toHaveText(expected) failed Expected: "$25.00" Received: "$30.00"');
        expect(pruned.dropped).toBe(1);
        expect(pruned.steps.map((s) => s.action)).toEqual(["navigate", "assert", "assert"]);
        expect(pruned.steps.at(-1)).toMatchObject({ source: "R-TOTAL" });
    }, 60_000);

    // Queue row 183 (C1c's WEB-027): a defect test lost its setup steps in pruning and ended up checking an alert nothing triggers.
    it("an observed-only defect test whose setup fails on replay keeps its steps: pruning must not leave a check that fails (WEB-027)", async () => {
        qtyOpen = true;
        const alert = { by: "css", value: "#msg" };
        const out = await authorWebSpec({
            ctx: ctxFor(scripted([
                { tool: "fill", input: { target: { by: "role", role: "textbox", value: "Quantity" }, value: "999" } },
                { tool: "click", input: { target: { by: "role", role: "button", value: "Update" } } },
                { tool: "assert", input: { check: "text", target: alert, expected: "Quantity must be at most 99" } },
                // The app moves on before the saved test is replayed: a fresh browser no longer gets the form.
                { tool: "finish", input: { result: "defect", explanation: "999 is refused although the cart allows it" }, then: () => void (qtyOpen = false) },
            ])),
            browser, baseUrl: BASE, model: emptyModel, scenario: { ...scenario, startPath: "/qty" },
        });
        qtyOpen = true;
        expect(out).toMatchObject({ status: "defect", capture: "observed_only" });
        // Not ["navigate", "assert"]: the fill and the click stay, so the saved test shows what it did (and the replay of its own steps can judge it).
        expect(out.steps.map((s) => s.action)).toEqual(["navigate", "fill", "click", "assert"]);
    }, 90_000);

    it("pruneByReplay of a captured defect test: only the final check may fail; another failing check keeps the original steps", async () => {
        seeded = true;
        const steps = TestSpecSchema.parse({
            testId: "WEB-003", title: "Pruned test", kind: "web", category: "c", source: { origin: "browser-agent" },
            steps: [
                { action: "navigate", url: "/cart" },
                { action: "click", locator: { by: "role", role: "button", value: "Gone already" } },
                // A check the setup it lost made pass: it fails now, and it is not the captured check.
                { action: "assert", check: "visible", locator: { by: "role", role: "alert", value: "Saved" } },
                { action: "assert", check: "exactText", locator: totalLocator, expected: "$25.00", source: "R-TOTAL" },
            ],
        }).steps;
        const pruned = await pruneByReplay(browser, BASE, steps, undefined, false, undefined, 'expect(locator).toHaveText(expected) failed Expected: "$25.00" Received: "$30.00"');
        expect(pruned.dropped).toBe(0);
        expect(pruned.steps).toEqual(steps);
    }, 60_000);

    // paid-shop-1 WEB-065 (and WEB-022, -044, -045, -061, -062; rbac WEB-063): the setup that built the cart failed on the pruning replay
    // (the account the test registers already existed there), was dropped, and the captured check still failed, now on an empty cart.
    // The saved test then failed the same way on every fresh app, and verification confirmed it high.
    it("pruneByReplay of a captured defect test keeps its setup when, without it, the captured check no longer fails the way it was captured", async () => {
        const steps = TestSpecSchema.parse({
            testId: "WEB-065", title: "Subtotal is the sum of line totals", kind: "web", category: "c", source: { origin: "browser-agent" },
            steps: [
                { action: "navigate", url: "/build" },
                { action: "click", locator: { by: "role", role: "button", value: "Add lamp" } },
                { action: "assert", check: "exactText", locator: { by: "label", value: "Subtotal" }, expected: "$81.50", source: "expected:1" },
            ],
        }).steps;
        buildOpen = false;
        try {
            const pruned = await pruneByReplay(browser, BASE, steps, undefined, false, undefined, 'expect(locator).toHaveText(expected) failed Expected: "$81.50" Received: "$47.00"');
            expect(pruned.dropped).toBe(0);
            expect(pruned.steps).toEqual(steps);
            // Without the captured failure there is nothing to compare with: nothing is dropped either.
            expect((await pruneByReplay(browser, BASE, steps, undefined, false)).dropped).toBe(0);
        } finally {
            buildOpen = true;
        }
    }, 60_000);
});
