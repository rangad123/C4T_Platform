/**
 * Round 9, generation lane, without a browser or a real model:
 *   - generated test data passes the browser's own rules: a date field that allows no future date gets a date on or before its max, and
 *     a number field with a step and no min gets a multiple of the step (the browser counts steps from 0);
 *   - a repair of a missing element also changes the later steps that name the same element (a second "Add to cart"), so the repaired
 *     test does not stop at the next one; earlier steps and checks that claim the element's text stay as they were;
 *   - the web repair guard refuses a re-written stated check that looks for other words than the ones it claimed;
 *   - healing and the repair without AI replay a test's request steps (a record it makes through the API), and say so when a step before
 *     the failing one cannot be repeated outside a run (an emailed code, another account's sign-in) instead of examining another page;
 *   - a phone repair of a check that a button is shown never offers the AI a plain label that reads the same.
 * The browser session and the step runner are stand-ins (vi.mock).
 */
import { describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ launched: 0, ran: [] as string[] }));
vi.mock("../../../src/engine/discovery/browser.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/discovery/browser.js")>()),
    BrowserSession: {
        launch: async () => {
            seen.launched++;
            return { page: { setDefaultTimeout: () => undefined, evaluate: async () => [] }, close: async () => undefined };
        },
    },
    settle: async () => undefined,
}));
vi.mock("../../../src/engine/web/interpreter.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/engine/web/interpreter.js")>()),
    locate: () => ({ count: async () => 0 }),
    executeStep: async (_page: unknown, step: { action: string }) => void seen.ran.push(step.action),
}));

import { createTestData } from "../../../src/engine/testdata/generate.js";
import { findDeterministicFixes } from "../../../src/engine/healing/deterministic.js";
import { proposeHeal } from "../../../src/engine/healing/heal.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import type { DeviceSession, ScreenElement } from "../../../src/engine/mobile/device/types.js";
import { proposePhoneRepair } from "../../../src/engine/mobile/repair/phone-repair.js";
import { applyLocator } from "../../../src/engine/healing/apply.js";
import { weakensWebTest } from "../../../src/engine/validation/repair.js";
import { TestSpecSchema, type Locator, type Step } from "../../../src/engine/spec/schema.js";

const NOW = new Date("2026-12-25T12:00:00Z");

describe("generated test data meets the field's limits", () => {
    it("a date with only a latest date (no future dates) is on or before it", () => {
        for (const seed of ["a", "b", "c", "d", "e"]) {
            const gen = createTestData({ seed, now: NOW });
            expect(gen.value({ type: "date", name: "incident_date", max: "2026-12-25" }) <= "2026-12-25").toBe(true);
            expect(gen.value({ type: "date", name: "dob", label: "Date of birth", max: "1960-01-01" }) <= "1960-01-01").toBe(true);
        }
    });

    it("a date without limits is still a coming date", () => {
        expect(createTestData({ seed: "a", now: NOW }).value({ type: "date", name: "due" }) > "2026-12-25").toBe(true);
    });

    it("a number with a step and no min is a multiple of the step", () => {
        for (const seed of ["a", "b", "c", "d", "e"]) {
            const gen = createTestData({ seed, now: NOW });
            expect(Number(gen.value({ type: "number", name: "quantity", step: 5 })) % 5).toBe(0);
            const v = Number(gen.value({ type: "number", name: "seats", step: "10", max: 100 }));
            expect(v % 10).toBe(0);
            expect(v).toBeLessThanOrEqual(100);
            expect(v).toBeGreaterThan(0);
        }
    });
});

describe("a repair changes every later step that names the missing element", () => {
    const add: Locator = { by: "role", role: "button", value: "Add to cart", exact: true };
    const basket: Locator = { by: "role", role: "button", value: "Add to basket", exact: true };
    const spec = TestSpecSchema.parse({
        testId: "WEB-001",
        title: "Two items",
        kind: "web",
        steps: [
            { action: "navigate", url: "/product/1" },
            { action: "click", locator: add },
            { action: "navigate", url: "/product/2" },
            { action: "click", locator: add },
            { action: "navigate", url: "/product/3" },
            { action: "click", locator: add },
            { action: "assert", check: "enabled", locator: add },
            { action: "assert", check: "hidden", locator: add },
            { action: "assert", check: "visible", locator: { by: "text", value: "Add to cart" } },
        ],
    });

    it("the step and the later ones change; the earlier one that found it and a check of its absence stay", () => {
        const r = applyLocator(spec, 3, add, basket);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const loc = (i: number) => (r.spec.steps[i] as { locator?: Locator }).locator;
        expect(loc(1)).toEqual(add);
        expect(loc(3)).toEqual(basket);
        expect(loc(5)).toEqual(basket);
        expect(loc(6)).toEqual(basket);
        expect(loc(7)).toEqual(add);
        expect(loc(8)).toEqual({ by: "text", value: "Add to cart" });
    });
});

describe("the web repair guard keeps the words a stated check claims", () => {
    const pay: Step = { action: "click", locator: { by: "role", role: "button", value: "Pay" }, description: "" } as Step;
    const original = (check: Step) => TestSpecSchema.parse({ testId: "WEB-002", title: "Pay", kind: "web", steps: [{ action: "navigate", url: "/checkout" }, pay, check] });
    const shown = (locator: Locator, check: "visible" | "hidden" = "visible") => ({ action: "assert", check, locator, source: "R3", description: "" }) as Step;
    const thanks: Locator = { by: "text", value: "Thank you for your order" };

    it("refuses a check of another text", () => {
        const why = weakensWebTest(original(shown(thanks)), [{ action: "navigate", url: "/checkout", description: "" } as Step, pay, shown({ by: "role", role: "heading", value: "Checkout" })]);
        expect(why).toMatch(/no longer looks for "Thank you for your order"/);
    });

    it("accepts the same words found another way", () => {
        expect(weakensWebTest(original(shown(thanks)), [{ action: "navigate", url: "/checkout", description: "" } as Step, pay, shown({ by: "role", role: "heading", value: "Thank you for your order" })])).toBeUndefined();
    });

    it("an absent text may be named more widely, not by other words", () => {
        const declined = original(shown({ by: "text", value: "Error: card declined" }, "hidden"));
        expect(weakensWebTest(declined, [declined.steps[0]!, pay, shown({ by: "text", value: "Error" }, "hidden")])).toBeUndefined();
        expect(weakensWebTest(declined, [declined.steps[0]!, pay, shown({ by: "text", value: "Warning" }, "hidden")])).toMatch(/no longer looks for/);
    });
});

describe("healing replays the steps the run did", () => {
    const missing = { by: "role", role: "button", value: "Delete user", exact: true } as Locator;
    const specWith = (before: Step) =>
        TestSpecSchema.parse({ testId: "WEB-003", title: "Remove a user", kind: "web", source: { origin: "browser-agent" }, steps: [{ action: "navigate", url: "/" }, before, { action: "click", locator: missing }] });
    const run = { testId: "WEB-003", status: "failed", durationMs: 1, failedStepIndex: 2, steps: [{ index: 2, title: "3. Click Delete user", status: "failed", error: "waiting for getByRole('button', { name: 'Delete user', exact: true })" }], artifacts: [], responses: [] } as unknown as ScriptRun;
    const input = (spec: ReturnType<typeof specWith>) => ({ browser: {} as never, baseUrl: "http://shop.test", spec, run });

    it("a request step that makes a record is repeated", async () => {
        seen.ran = [];
        await proposeHeal(input(specWith({ action: "request", method: "POST", path: "/api/users", body: { name: "Ada" }, auth: "default" } as Step)));
        expect(seen.ran).toEqual(["navigate", "request"]);
        seen.ran = [];
        await findDeterministicFixes(input(specWith({ action: "request", method: "POST", path: "/api/users", body: { name: "Ada" }, auth: "default" } as Step)));
        expect(seen.ran).toEqual(["navigate", "request"]);
    });

    it("a sign-in as another account or an emailed code before the failing step is said, and no page is examined", async () => {
        seen.launched = 0;
        const asAdmin = specWith({ action: "continueAs", account: "admin" } as Step);
        expect(await proposeHeal(input(asAdmin))).toEqual({ status: "none", reason: expect.stringMatching(/step 2 signs in as another test account/) });
        expect(await findDeterministicFixes(input(asAdmin))).toEqual({ status: "none", reason: expect.stringMatching(/step 2 signs in as another test account/) });
        const code = specWith({ action: "email", to: "qa+{{unique}}@mail.test", use: "code", locator: { by: "label", value: "Code" } } as Step);
        expect(await proposeHeal(input(code))).toEqual({ status: "none", reason: expect.stringMatching(/step 2 reads an email/) });
        expect(seen.launched).toBe(0);
    });
});

describe("a phone repair of a check that a button shows", () => {
    it("never offers a plain label that reads the same, so a missing button stays a failure", async () => {
        const label: ScreenElement = { index: 0, cls: "TextView", text: "Checkout", desc: "", id: "", clickable: false, longClickable: false, scrollable: false, editable: false, password: false, checkable: false, checked: false, enabled: true, focused: false, bounds: [0, 0, 200, 80] };
        const screen = { package: "com.example.shop", width: 1080, height: 1920, elements: [label], fingerprint: "Checkout", keyboard: false, outsideApp: false };
        const session: DeviceSession = { kind: "local", deviceName: "memory", snapshot: async () => screen, act: async () => ({ ok: true, snapshot: screen }), close: async () => undefined } as DeviceSession;
        const asked: string[] = [];
        const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: (async () => (asked.push("repair"), { index: 0, reason: "The same words" })) as LlmClient["object"] } as LlmClient;
        const spec = TestSpecSchema.parse({ testId: "MOB-001", title: "Checkout shows", kind: "mobile", platform: "android", source: { origin: "exploration" }, steps: [{ action: "assert", check: "visible", locator: { by: "role", role: "button", value: "Checkout" } }] });
        const run = { testId: "MOB-001", status: "failed", durationMs: 1, failedStepIndex: 0, steps: [{ index: 0, title: "x", status: "failed", durationMs: 1, error: "assert visible: expected true within 15000ms (last: <unresolved>)" }], artifacts: [], responses: [] } as unknown as ScriptRun;
        const passed = { testId: "MOB-001", status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] } as unknown as ScriptRun;
        const r = await proposePhoneRepair({ ctx: { llm, emit: () => undefined, openDevice: (async () => session) as NonNullable<EngineContext["openDevice"]> }, spec, run, target: { appPackage: "com.example.shop" } as never, rerun: async () => passed });
        expect(r.status).toBe("none");
        expect(asked).toEqual([]);
    });
});
