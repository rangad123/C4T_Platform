/** Quality round 6, detection lane: checks and verdicts that judged the wrong thing, proven without a browser. */
import { describe, expect, it } from "vitest";
import { loadPerfRuntime } from "../../../src/engine/performance/checks.js";
import { loadInputRuntime } from "../../../src/engine/inputs/checks.js";
import { generateHealthSpecs } from "../../../src/engine/health/specs.js";
import { verdictOf } from "../../../src/engine/findings/reproduce.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { attemptOf, executionFinding, fromCandidate } from "../../../src/platform/findings/adapters.js";
import { modelFor } from "../../fixtures/checks-app.js";
import { loadLatencyRuntime, generateLatencySpecs } from "../../../src/engine/performance/latency.js";
import { loadLoadRuntime } from "../../../src/engine/performance/load.js";
import { budgetProblem } from "../../../src/engine/performance/budgets.js";

describe("page speed: layout shift", () => {
    const { perfCls } = loadPerfRuntime();

    it("is the worst burst of shifts, not every shift added up", () => {
        // 0.06 at 3 s and 0.06 at 6 s: two bursts, so 0.06 (under the 0.1 budget), not 0.12.
        expect(perfCls([[3000, 0.06], [6000, 0.06]])).toBeCloseTo(0.06);
        // Shifts under 1 s apart are one burst.
        expect(perfCls([[1000, 0.05], [1500, 0.05], [1900, 0.05]])).toBeCloseTo(0.15);
        // A burst is at most 5 s long, however close its shifts.
        expect(perfCls([0, 900, 1800, 2700, 3600, 4500, 5400].map((t) => [t, 0.02] as [number, number]))).toBeCloseTo(0.12);
        expect(perfCls([])).toBe(0);
    });
});

/** A page whose forms the input check reads through this stand-in: one GET form, one required text field. */
type Emit = (status: number, sentAt?: number) => void;
function fakePage(o: { submits: Array<{ formNoValidate: boolean }>; onGoto?: (emit: Emit) => void; onClick?: (emit: Emit) => void }) {
    const handlers: Record<string, Array<(x: unknown) => void>> = {};
    const emit: Emit = (status, sentAt = Date.now()) =>
        (handlers.response ?? []).forEach((h) => h({ status: () => status, url: () => "http://shop.test/api/recommendations?_=" + sentAt, request: () => ({ timing: () => ({ startTime: sentAt }) }) }));
    const form = { noValidate: false, querySelector: () => o.submits[0] ?? null, querySelectorAll: () => o.submits };
    const field = { tagName: "INPUT", getAttribute: (k: string) => (k === "type" ? "text" : null), required: true, name: "q", validity: { valueMissing: true }, willValidate: true };
    let evaluations = 0;
    const loc: Record<string, unknown> = {
        nth: () => loc,
        first: () => loc,
        waitFor: async () => undefined,
        locator: () => loc,
        count: async () => 1,
        isVisible: async () => true,
        isEnabled: async () => true,
        isEditable: async () => true,
        fill: async () => undefined,
        press: async () => undefined,
        inputValue: async () => "",
        getAttribute: async () => null,
        click: async () => o.onClick?.(emit),
        evaluate: async (fn: (el: unknown, a?: unknown) => unknown, a?: unknown) => fn(form, a),
        evaluateAll: async (fn: (els: unknown[], a?: unknown) => unknown, a?: unknown) => fn([field], a),
    };
    const page = {
        url: () => "http://shop.test/search",
        on: (k: string, h: (x: unknown) => void) => void (handlers[k] ??= []).push(h),
        off: (k: string, h: (x: unknown) => void) => void (handlers[k] = (handlers[k] ?? []).filter((x) => x !== h)),
        goto: async () => o.onGoto?.(emit),
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        locator: () => loc,
        // 1: the forms; 2: was the page blank before; then each probe's state.
        evaluate: async () => (++evaluations === 1 ? [{ index: 0, method: "get", label: "q", text: true, upload: false }] : evaluations === 2 ? false : { markup: false, blank: false }),
    };
    return page as never;
}

describe("input handling", () => {
    const rt = loadInputRuntime();
    const forms = [{ index: 0, method: "get", label: "q" }];

    it("a formnovalidate draft button beside a submit button that validates does not make a required field submittable empty", async () => {
        const found = await rt.inputLimits(fakePage({ submits: [{ formNoValidate: true }, { formNoValidate: false }] }), forms);
        expect(found.filter((f) => f.kind === "required")).toEqual([]);
        // Every submit control switching the checks off still does.
        const off = await rt.inputLimits(fakePage({ submits: [{ formNoValidate: true }, { formNoValidate: true }] }), forms);
        expect(off.map((f) => f.kind)).toEqual(["required"]);
    });

    it("a server error the page answers whenever it is opened is not the form's answer to the probe", async () => {
        await expect(rt.inputAssert(fakePage({ submits: [{ formNoValidate: false }], onGoto: (emit) => emit(500) }), "safe nolimits")).resolves.toBeUndefined();
        // The same error only after a submit is.
        await expect(rt.inputAssert(fakePage({ submits: [{ formNoValidate: false }], onClick: (emit) => emit(500) }), "safe nolimits")).rejects.toThrow(/makes the server fail \(HTTP 500\)/);
    });

    it("errors are told apart by when their request was sent, not by when the answer came", async () => {
        // A slow 500 from a request the page sent before the probe began, answered after the submit: the page's own.
        await expect(rt.inputAssert(fakePage({ submits: [{ formNoValidate: false }], onClick: (emit) => emit(500, Date.now() - 60_000) }), "safe nolimits")).resolves.toBeUndefined();
        // The probe's own 500 answered so late that the next probe's page is opening: still the probe's.
        let sent = 0;
        const late = fakePage({ submits: [{ formNoValidate: false }], onClick: () => { sent = Date.now(); while (Date.now() <= sent); /* the next page opens a moment later */ }, onGoto: (emit) => void (sent && emit(500, sent)) });
        await expect(rt.inputAssert(late, "safe nolimits")).rejects.toThrow(/makes the server fail \(HTTP 500\)/);
    });
});

describe("verification of a page health finding", () => {
    it("a health check failing the same way 3 times is an application defect, not the planner's guess", () => {
        const draft = generateHealthSpecs(modelFor("http://shop.test", [{ path: "/", type: "home" }]), { maxPages: 1 })[0]!;
        const spec = TestSpecSchema.parse({ ...draft, testId: "WEB-001" });
        const at = spec.steps.findIndex((s) => s.action === "assert" && s.check === "noFailedRequests");
        const error = "Error: Page health check failed: 1 request to this site failed\n- [high] GET /api/cart returned HTTP 500";
        const run: ScriptRun = {
            testId: "WEB-001",
            status: "failed",
            durationMs: 5,
            error,
            failedStepIndex: at,
            steps: spec.steps.map((_, i) => ({ index: i, title: `${i + 1}`, status: i < at ? "passed" : i === at ? "failed" : "skipped", ...(i === at ? { error } : {}) })) as ScriptRun["steps"],
            artifacts: [],
            responses: [],
        };
        const test = { id: "t-1", title: spec.title, spec, meta: null };
        const f = executionFinding(test, run);
        const tried = [1, 2, 3].map(() => attemptOf(run, spec));
        const record = { id: "f-1", projectId: "p", testId: "t-1", state: "verification_pending", firstSeenAt: "2026-12-24T00:00:00.000Z", attempts: [], fingerprint: f.fingerprint, finding: f } as never;
        const view = fromCandidate(record, test, tried);
        expect(view.expected.stated).toBe("explicit");
        const verdict = verdictOf(view, tried, { clean: true, note: "in a fresh browser each time" });
        expect(verdict.classification.class).toBe("app_defect");
        expect(verdict.to).toBe("reproduced");
    });
});

describe("speed and load budgets (owner 2026-12-24: units are understood, an unknown word is refused)", () => {
    it("a time takes ms or s and page weight kb or mb; a plain number keeps its meaning", () => {
        const perf = loadPerfRuntime().perfParse("lcp:2.5s ttfb:800ms weight:3mb cls:0.1 fcp:1500").budgets;
        expect(perf).toMatchObject({ lcp: 2500, ttfb: 800, weight: 3 * 1048576, cls: 0.1, fcp: 1500 });
        expect(loadLatencyRuntime().latencyParse("p95:800ms max:2s").p95).toBe(800);
        expect(loadLatencyRuntime().latencyParse("p95:800ms max:2s").max).toBe(2000);
        expect(loadLoadRuntime().loadParse("p95:2s seconds:5s users:4")).toMatchObject({ p95: 2000, seconds: 5, users: 4 });
        // The step's own description quotes the budget as set.
        const spec = generateLatencySpecs([{ method: "GET", path: "/api/items", source: "traffic", examplePath: "/api/items" } as never], { maxEndpoints: 1, budgets: "p95:2.5s" })[0]!;
        expect(spec.expectedResults).toEqual(["95% of responses arrive within 2.5 s"]);
    });

    it("a word the checks would not understand is refused with that word named", () => {
        expect(budgetProblem("lcp:2.5s p95:800ms cls:0.1 slow-4g signed-in", "performance")).toBeUndefined();
        expect(budgetProblem("p95:500ms errors:2 users:5 seconds:5", "load")).toBeUndefined();
        expect(budgetProblem("lcp:fast", "performance")).toMatch(/^“lcp:fast” is not understood\. Budgets look like /);
        expect(budgetProblem("lcp:3000 speedy", "performance")).toMatch(/^“speedy” is not understood/);
        // A unit that does not fit the measure, and a load word among the speed budgets.
        expect(budgetProblem("cls:0.1s", "performance")).toMatch(/“cls:0\.1s”/);
        expect(budgetProblem("users:5", "performance")).toMatch(/“users:5”/);
        expect(budgetProblem("lcp:2500", "load")).toMatch(/^“lcp:2500” is not understood\. Limits look like /);
    });
});
