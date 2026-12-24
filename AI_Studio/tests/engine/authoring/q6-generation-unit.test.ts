/**
 * Round 6, generation lane: phone repair that judges the screen the way Taqwright finds elements (whole text, case kept, fallbacks), repeats the
 * steps the project allows, never swaps in the opposite control or a plain label for a control, and knows a text check's missing element; and web
 * healing that knows a field step's "No field labelled" failure. In-memory phone, scripted model, fake runner: no device, browser or AI.
 */
import { describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { eligibility } from "../../../src/engine/healing/failure.js";
import type { HealResult } from "../../../src/engine/healing/heal.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import type { DeviceSession, ScreenElement, ScreenSnapshot } from "../../../src/engine/mobile/device/types.js";
import { phoneMatchesRule } from "../../../src/engine/mobile/repair/deterministic.js";
import { phoneElementMissing, proposePhoneRepair, REPAIR_SYSTEM } from "../../../src/engine/mobile/repair/phone-repair.js";
import { matchesOnScreen } from "../../../src/engine/mobile/repair/screen-match.js";
import { TestSpecSchema, type Locator, type Step, type TestSpec } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";

const PKG = "com.example.notes";
const el = (index: number, over: Partial<ScreenElement>): ScreenElement => ({ index, cls: "Button", text: "", desc: "", id: "", clickable: true, longClickable: false, scrollable: false, editable: false, password: false, checkable: false, checked: false, enabled: true, focused: false, bounds: [0, index * 100, 200, index * 100 + 80], ...over });
const screenOf = (elements: ScreenElement[]): ScreenSnapshot => ({ package: PKG, width: 1080, height: 1920, elements, fingerprint: elements.map((e) => e.text || e.desc).join("|"), keyboard: false, outsideApp: false });

/** A phone whose screens follow taps: `next[screen][index]` is the screen a tap leads to. A restart goes back to screen 0. */
function phone(screens: ScreenElement[][], next: Record<number, Record<number, number>> = {}) {
    let at = 0;
    const taps: string[] = [];
    const session: DeviceSession = {
        kind: "local",
        deviceName: "memory",
        snapshot: async () => screenOf(screens[at]!),
        act: async (a) => {
            if (a.kind === "restart") at = 0;
            if (a.kind === "tap") {
                taps.push(screens[at]![a.index]!.text || screens[at]![a.index]!.desc);
                at = next[at]?.[a.index] ?? at;
            }
            return { ok: true, snapshot: screenOf(screens[at]!) };
        },
        close: async () => undefined,
    };
    return { open: (async () => session) as NonNullable<EngineContext["openDevice"]>, taps };
}

function model(pick: number | null) {
    const calls: string[] = [];
    const llm: LlmClient = {
        modelName: "scripted",
        model: {} as never,
        usage: { inputTokens: 0, outputTokens: 0 },
        text: async () => "",
        object: (async ({ system }: { system: string }) => {
            calls.push(system);
            if (system !== REPAIR_SYSTEM) throw new Error("unexpected call");
            return { index: pick, reason: "The same control" };
        }) as LlmClient["object"],
    };
    return { llm, calls };
}

const spec = (steps: Step[]): TestSpec => TestSpecSchema.parse({ testId: "MOB-001", title: "Phone journey", kind: "mobile", platform: "android", steps, source: { origin: "exploration" } });
const failedAt = (index: number, error: string): ScriptRun => ({ testId: "MOB-001", status: "failed", durationMs: 1, failedStepIndex: index, steps: [{ index, title: "x", status: "failed", durationMs: 1, error }], artifacts: [], responses: [] }) as unknown as ScriptRun;
const passed = (): ScriptRun => ({ testId: "MOB-001", status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] }) as unknown as ScriptRun;
const NOT_FOUND = 'waitFor: locator (xpath=x) did not reach state "visible" within 15000ms';
const config = { LLM_DETERMINISTIC_REPAIR: "true" } as unknown as Config;

describe("phone repair judges the screen the way Taqwright finds elements", () => {
    it("a text locator finds the whole text with its case, as Taqwright's getByText does by default", () => {
        const els = [el(0, { text: "Continue to payment" }), el(1, { text: "Sign in" })];
        expect(matchesOnScreen({ by: "text", value: "Continue" }, els)).toEqual([]);
        expect(matchesOnScreen({ by: "text", value: "Sign In" }, els)).toEqual([]);
        expect(matchesOnScreen({ by: "text", value: "Continue", exact: false }, els).map((e) => e.index)).toEqual([0]);
    });

    it("a button renamed from “Sign In” to “Sign in” is missing for the test, so a repair is suggested", async () => {
        const p = phone([[el(0, { text: "Sign in", id: "signin_button" })]]);
        const r = await proposePhoneRepair({ ctx: { llm: model(null).llm, emit: () => undefined, openDevice: p.open, config }, spec: spec([{ action: "click", locator: { by: "text", value: "Sign In" } } as Step]), run: failedAt(0, NOT_FOUND), target: { appPackage: PKG } as never, rerun: async () => passed() });
        expect(r).toMatchObject({ status: "proposed", proposal: { newLocator: { by: "testId", value: "signin_button" } } });
    });

    it("an earlier step that the script found through its fallback is repeated through it too", async () => {
        const p = phone([[el(0, { cls: "ImageButton", desc: "Menu", id: "menu_new" })], [el(0, { text: "Settings", id: "settings_btn" })]], { 0: { 0: 1 } });
        const steps = [
            { action: "click", locator: { by: "testId", value: "menu_old", fallbacks: [{ by: "uiSelector", value: 'new UiSelector().resourceId("x")' }, { by: "label", value: "Menu" }] } },
            { action: "click", locator: { by: "testId", value: "settings_old" } },
        ] as Step[];
        const r = await proposePhoneRepair({ ctx: { llm: model(0).llm, emit: () => undefined, openDevice: p.open, config }, spec: spec(steps), run: failedAt(1, NOT_FOUND), target: { appPackage: PKG } as never, rerun: async () => passed() });
        expect(p.taps).toEqual(["Menu"]);
        expect(r).toMatchObject({ status: "proposed", proposal: { stepIndex: 1, newLocator: { by: "testId", value: "settings_btn" } } });
    });

    it("the repaired step gets fallbacks for the new element, and the old step's fallbacks are dropped (owner 2026-12-24)", async () => {
        const p = phone([[el(0, { text: "Settings", id: "settings_btn" })]]);
        const old: Locator = { by: "testId", value: "settings_old", fallbacks: [{ by: "label", value: "Old settings" }] };
        const r = await proposePhoneRepair({ ctx: { llm: model(0).llm, emit: () => undefined, openDevice: p.open, config }, spec: spec([{ action: "click", locator: old } as Step]), run: failedAt(0, NOT_FOUND), target: { appPackage: PKG } as never, rerun: async () => passed() });
        expect(r.status).toBe("proposed");
        if (r.status !== "proposed") return;
        expect(r.proposal.newLocator).toMatchObject({ by: "testId", value: "settings_btn" });
        expect(r.proposal.newLocator.fallbacks).toContainEqual({ by: "text", value: "Settings" });
        expect(r.proposal.newLocator.fallbacks).not.toContainEqual({ by: "label", value: "Old settings" });
    });

    it("a text or value check whose element was never there is a missing element", () => {
        expect(phoneElementMissing('assert text: expected "contains \\"$10.00\\"" within 15000ms (got: <unresolved>)')).toBe(true);
        expect(phoneElementMissing('assert value: expected "Ada" within 15000ms (got: <unresolved>)')).toBe(true);
        expect(phoneElementMissing('assert text: expected "contains \\"$10.00\\"" within 15000ms (got: "$9.00")')).toBe(false);
    });
});

describe("phone repair never suggests another control", () => {
    it("a missing button is not replaced by a plain label that reads the same", () => {
        const checkout = { by: "role", role: "button", value: "Checkout" } as const;
        expect(phoneMatchesRule("same-text", checkout, el(1, { cls: "TextView", text: "Checkout", clickable: false }))).toBe(false);
        // A tappable text that reads the same is the same control (a button that became a link).
        expect(phoneMatchesRule("same-text", checkout, el(1, { cls: "TextView", text: "Checkout" }))).toBe(true);
    });

    it("the AI's choice of the opposite control is refused, even when the test then passes", async () => {
        const p = phone([[el(0, { text: "Disable sync", id: "sync_toggle" })]]);
        const m = model(0);
        const r = await proposePhoneRepair({ ctx: { llm: m.llm, emit: () => undefined, openDevice: p.open, config }, spec: spec([{ action: "click", locator: { by: "text", value: "Enable sync" } } as Step]), run: failedAt(0, NOT_FOUND), target: { appPackage: PKG } as never, rerun: async () => passed() });
        expect(m.calls).toHaveLength(1);
        expect(r.status).toBe("none");
    });
});

describe("a phone repair repeats the steps the project allows", () => {
    it("with “Include tests that change data” on, a Save before the failing step is repeated and a repair is suggested", async () => {
        const p = phone([[el(0, { text: "Save note", id: "save" })], [el(0, { text: "Done", id: "done_btn" })]], { 0: { 0: 1 } });
        const s = spec([{ action: "click", locator: { by: "text", value: "Save note" } }, { action: "click", locator: { by: "testId", value: "done_old" } }] as Step[]);
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_adapter, batch) {
                return batch.scripts.map((x) => (x.content.includes("done_btn") ? passed() : failedAt(1, 'waitFor: locator (id=done_old) did not reach state "visible" within 15000ms')));
            },
        };
        const heals: HealResult[] = [];
        const cfg = loadConfig({});
        const ctx: EngineContext = { config: cfg, llm: model(0).llm, emit: () => undefined, openDevice: p.open };
        await validateBatch(
            ctx,
            { scratchDir: cfg.scratchDir, env: { baseUrl: `android-app://${PKG}`, headless: true }, render: { baseUrl: `android-app://${PKG}` }, model: { pages: [], apis: [] } as unknown as AppModel, maxRepairAttempts: 0, workers: 1, executor, mobile: { target: { appPackage: PKG }, avd: "test" } as never, allowPurchases: true },
            [{ spec: s, framework: "taqwright" }],
            { async onAttempt() {}, async onFinal() {}, async onHealing(_t, h) { heals.push(h); } },
        );
        expect(p.taps).toEqual(["Save note"]);
        expect(heals).toHaveLength(1);
        expect(heals[0]).toMatchObject({ status: "proposed", proposal: { stepIndex: 1, newLocator: { by: "testId", value: "done_btn" } } });
    });
});

describe("web healing knows a field step's failure", () => {
    const web = TestSpecSchema.parse({ testId: "WEB-001", title: "Sign up", kind: "web", steps: [{ action: "navigate", url: "/signup" }, { action: "fill", locator: { by: "label", value: "E-mail" }, value: "a@b.test" }], source: { origin: "browser-agent" } });
    const run = (error: string) => ({ testId: "WEB-001", status: "failed", durationMs: 1, failedStepIndex: 1, steps: [{ index: 1, title: "Fill", status: "failed", durationMs: 1, error }], artifacts: [], responses: [] }) as unknown as ScriptRun;

    it("“No field labelled …” is a missing field, so it may be healed", () => {
        expect(eligibility(web, run('Error: No field labelled "E-mail". Fields on this page: "Email" (text field), "Password" (password field).')).ok).toBe(true);
    });
    it("several fields that could be it are not a missing one", () => {
        expect(eligibility(web, run('Error: No field labelled "E-mail", and 2 fields have a placeholder that starts with it ("E-mail address", "E-mail again"), so the step does not pick one. Point the step at one field.'))).toMatchObject({ ok: false });
    });
});
