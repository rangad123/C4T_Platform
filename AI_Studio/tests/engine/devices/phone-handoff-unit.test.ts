/**
 * Native crashes of apps with long package names, and what a phone run hands on to the parts around it: the device lock between runs and explorations, the test account and start state a runner
 * gets, and what the phone repair is given (the run's device, the app file, the project's data-change setting). No phone, no adb, no platform.
 */
import { describe, expect, it } from "vitest";
import { WireMobile } from "../../../src/agent-protocol/schema.js";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext, EngineEvent } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import type { DeviceAction, DeviceSession, OpenDeviceOptions, ScreenElement, ScreenSnapshot } from "../../../src/engine/mobile/device/types.js";
import { DEVICE_BUSY, withDeviceLock } from "../../../src/engine/mobile/emulator.js";
import { crashesIn } from "../../../src/engine/mobile/quality/logcat.js";
import { proposePhoneRepair } from "../../../src/engine/mobile/repair/phone-repair.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";
import { deviceRunEnv } from "../../../src/platform/runners/agent-routing.js";

const PKG = "com.example.shop";

describe("native crashes", () => {
    it("are found for an app whose package is longer than 15 characters (the kernel keeps the last 15 of its name)", () => {
        // Android logs "pid N (<comm>)": com.example.shopapp becomes "example.shopapp", its :sync process "xample.app:sync".
        const native = (comm: string) => `1697040003.400  6000  6001 F libc: Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 6001 (RenderThread), pid 6000 (${comm})`;
        expect(crashesIn(native("example.shopapp"), "com.example.shopapp").map((c) => c.kind)).toEqual(["native"]);
        expect(crashesIn(native("xample.app:sync"), "com.example.app").map((c) => c.kind)).toEqual(["native"]);
        // Another app's short name never counts.
        expect(crashesIn(native("other.shopapp12"), "com.example.shopapp")).toEqual([]);
    });
});

describe("the device lock", () => {
    it("tells a run that has to wait, and a stop ends the wait at once without running it", async () => {
        let release!: () => void;
        const first = withDeviceLock(() => new Promise<void>((r) => (release = r)));
        const said: string[] = [];
        const stop = new AbortController();
        let ran = false;
        const second = withDeviceLock(async () => void (ran = true), { signal: stop.signal, log: (m) => said.push(m) });
        expect(said).toEqual([DEVICE_BUSY]);
        stop.abort();
        await expect(second).rejects.toThrow("Job cancelled");
        release();
        await first;
        // The turn it gave up passes without running it; the next user gets the device.
        expect(await withDeviceLock(async () => "next")).toBe("next");
        expect(ran).toBe(false);
    });
});

describe("a phone run on a runner", () => {
    it("gets the project's test account and nothing else of the run's environment", () => {
        const env = deviceRunEnv({ baseUrl: "android-app://com.example.shop", headless: true, credentials: { username: "tester", password: "Fake-Pass-1234", totpSecret: "JBSWY3DPEHPK3PXP" }, apiToken: "tok", roles: [{ name: "admin", username: "a", password: "b" }], storageState: "{}" });
        expect(env).toEqual({ baseUrl: "android-app://com.example.shop", headless: true, credentials: { username: "tester", password: "Fake-Pass-1234" } });
    });

    it("keeps the project's clean start, permissions to grant and start-up budget in the task", () => {
        const m = WireMobile.parse({ appPackage: PKG, cleanStart: true, grantPermissions: ["android.permission.CAMERA"], startupBudgetMs: 3000 });
        expect(m).toMatchObject({ cleanStart: true, grantPermissions: ["android.permission.CAMERA"], startupBudgetMs: 3000 });
    });
});

// ── the phone repair ────────────────────────────────────────────────────────

const el = (index: number, o: Partial<ScreenElement>): ScreenElement => ({ index, cls: "Button", text: "", desc: "", id: "", clickable: true, longClickable: false, scrollable: false, editable: false, password: false, checkable: false, checked: false, enabled: true, focused: false, bounds: [0, index * 200, 1080, index * 200 + 180], ...o });
const screen = (elements: ScreenElement[]): ScreenSnapshot => ({ package: PKG, width: 1080, height: 2400, elements, fingerprint: elements.map((e) => e.id).join(","), keyboard: false, outsideApp: false });
const FORM = screen([el(0, { text: "Save", id: "save_button" })]);
const NEXT = screen([el(0, { text: "Continue", id: "next_new" })]);

/** A phone that shows a form with "Save"; tapping it shows the next screen. It records what it was opened with and what it was asked to do. */
function phone() {
    const opened: OpenDeviceOptions[] = [];
    const acts: DeviceAction[] = [];
    let at = FORM;
    const session: DeviceSession = {
        kind: "local",
        deviceName: "Pixel (emulator-5554)",
        snapshot: async () => at,
        act: async (a) => {
            acts.push(a);
            if (a.kind === "restart") at = FORM;
            if (a.kind === "tap" && at === FORM) at = NEXT;
            return { ok: true, snapshot: at };
        },
        close: async () => undefined,
    };
    return { opened, acts, open: async (o: OpenDeviceOptions) => (opened.push(o), session) };
}

const spec = TestSpecSchema.parse({ testId: "MOB-001", title: "Save and go on", kind: "mobile", steps: [{ action: "click", locator: { by: "text", value: "Save" } }, { action: "click", locator: { by: "testId", value: "next_old" } }], source: { origin: "imported" } });
const failed: ScriptRun = { testId: "MOB-001", status: "failed", durationMs: 1, failedStepIndex: 1, error: "x", steps: [{ index: 1, title: "x", status: "failed", durationMs: 1, error: 'waitFor: locator (id=next_old) did not reach state "visible" within 15000ms' }], artifacts: [], responses: [] };

describe("the phone repair", () => {
    it("opens the device the run uses, with the app file", async () => {
        for (const [runsOn, extra, want] of [
            [{ kind: "emulator" }, {}, { emulatorOnly: true }],
            [{ kind: "phone", serial: "R58N20ABCDE" }, {}, { serial: "R58N20ABCDE" }],
            [undefined, { exploredOn: { serial: "R58N20ABCDE", emulator: false, at: "2026-12-24T00:00:00.000Z" } }, { serial: "R58N20ABCDE" }],
        ] as const) {
            const p = phone();
            const ctx = { llm: undefined as never, emit: () => undefined, openDevice: p.open };
            await proposePhoneRepair({ ctx, spec, run: failed, target: { appPackage: PKG, apkPath: "/store/p1/_apps/app.apk", ...(runsOn ? { runsOn } : {}), ...extra } as never, rerun: async () => undefined });
            expect(p.opened[0]).toMatchObject({ appPackage: PKG, apkPath: "/store/p1/_apps/app.apk", ...want });
        }
    });

    it("repeats a step that changes data when the project allows tests that change data", async () => {
        const p = phone();
        const events: EngineEvent[] = [];
        const ctx: EngineContext = { config: loadConfig({}), llm: undefined as never, emit: (e) => events.push(e), openDevice: p.open };
        const executor: ScriptExecutor = { name: "fake", execute: async (_a, batch) => batch.scripts.map(() => failed) };
        await validateBatch(
            ctx,
            { scratchDir: ctx.config.scratchDir, env: { baseUrl: `android-app://${PKG}`, headless: true }, render: { baseUrl: `android-app://${PKG}` }, model: { pages: [], apis: [] } as unknown as AppModel, maxRepairAttempts: 1, repairsAreDrafts: true, workers: 1, executor, mobile: { target: { appPackage: PKG }, avd: "" }, allowPurchases: true },
            [{ spec, framework: "taqwright" }],
            { async onAttempt() {}, async onFinal() {}, async onHealing() {} },
        );
        // The "Save" step before the failing one was tapped on the phone, not refused as a data change.
        expect(p.acts).toContainEqual({ kind: "tap", index: 0 });
        expect(events.find((e) => e.kind === "phone_repair_none")?.message ?? "").not.toContain("could not be repeated");
    });
});
