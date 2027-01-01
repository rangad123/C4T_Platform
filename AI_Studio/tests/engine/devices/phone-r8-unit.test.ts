/**
 * Round 8, phone lane: the phone repair repeats every step a written phone test has (rows scrolled to, swipes, a run's own values), a renamed
 * list row is repaired, and a crash late in a long exploration keeps the steps that led to it. In-memory phones only: no adb, no AI, no phone.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../src/config.js";
import { runMobileScripts } from "../../../src/engine/validation/mobile-runner.js";
import { withPhoneChecks } from "../../../src/engine/mobile/quality/run-checks.js";
import { PHONE_CRASH_PREFIX } from "../../../src/engine/mobile/quality/findings.js";
import type { EngineContext, EngineEvent } from "../../../src/engine/context.js";
import { applyLocator } from "../../../src/engine/healing/apply.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import type { DeviceAction, DeviceSession, OpenDeviceOptions, ScreenElement, ScreenSnapshot } from "../../../src/engine/mobile/device/types.js";
import { explore, ModelBudget } from "../../../src/engine/mobile/explore/explorer.js";
import { QualityCollector } from "../../../src/engine/mobile/quality/explore.js";
import { proposePhoneRepair } from "../../../src/engine/mobile/repair/phone-repair.js";
import type { AppCrash } from "../../../src/engine/mobile/quality/types.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { MemoryDevice, type AppDef, type El } from "../../fixtures/memory-device.js";

const PKG = "com.example.shop";

// ── the phone repair ────────────────────────────────────────────────────────

const el = (index: number, o: Partial<ScreenElement>): ScreenElement => ({ index, cls: "Button", text: "", desc: "", id: "", clickable: true, longClickable: false, scrollable: false, editable: false, password: false, checkable: false, checked: false, enabled: true, focused: false, bounds: [0, index * 200, 1080, index * 200 + 180], ...o });
const screen = (elements: ScreenElement[]): ScreenSnapshot => ({ package: PKG, width: 1080, height: 2400, elements, fingerprint: elements.map((e) => `${e.id}|${e.text}`).join(","), keyboard: false, outsideApp: false });

/**
 * A menu whose "Settings" row shows only after one scroll down; the row opens a screen with "Continue" (id next_new). `rowWord` renames the row.
 * `rowAtTop` shows the row without scrolling. Typing goes into an e-mail field on the menu. Records what the repair did.
 */
function menuPhone(o: { rowWord?: string; rowAtTop?: boolean } = {}) {
    const acts: DeviceAction[] = [];
    let scrolled = false;
    let next = false;
    const row = o.rowWord ?? "Settings";
    const menu = () => screen([el(0, { cls: "RecyclerView", id: "menu_list", scrollable: true, clickable: false }), el(1, { cls: "EditText", id: "email", editable: true }), el(2, { text: "Account", id: "row_account" }), ...(scrolled || o.rowAtTop ? [el(3, { text: row, id: "row_settings" })] : [])]);
    const NEXT = screen([el(0, { text: "Continue", id: "next_new" })]);
    const session: DeviceSession = {
        kind: "local",
        deviceName: "Pixel (emulator-5554)",
        snapshot: async () => (next ? NEXT : menu()),
        act: async (a) => {
            acts.push(a);
            if (a.kind === "restart") [scrolled, next] = [false, false];
            if (a.kind === "scroll" && a.direction === "down") scrolled = true;
            if (a.kind === "scroll" && a.direction === "up") scrolled = false;
            if (a.kind === "tap" && !next && a.index === 3 && (scrolled || o.rowAtTop)) next = true;
            return { ok: true, snapshot: next ? NEXT : menu() };
        },
        close: async () => undefined,
    };
    const opened: OpenDeviceOptions[] = [];
    return { acts, opened, session, open: async (x: OpenDeviceOptions) => (opened.push(x), session) };
}

const specOf = (steps: Step[]) => TestSpecSchema.parse({ testId: "MOB-001", title: "Open Settings", kind: "mobile", steps, source: { origin: "exploration" } });
const failedAt = (index: number, error: string): ScriptRun => ({ testId: "MOB-001", status: "failed", durationMs: 1, failedStepIndex: index, error, steps: [{ index, title: "x", status: "failed", durationMs: 1, error }], artifacts: [], responses: [] });
const passed: ScriptRun = { testId: "MOB-001", status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] };
const MISSING = 'waitFor: locator (id=next_old) did not reach state "visible" within 15000ms';
const settings = { by: "text", value: "Settings" } as const;
const nextOld = { by: "testId", value: "next_old" } as const;

/** An AI double that picks the element with this text from the screen it is shown. */
function picks(text: string): LlmClient {
    return {
        modelName: "scripted",
        model: {} as never,
        usage: { inputTokens: 0, outputTokens: 0 },
        text: async () => "",
        object: (async ({ prompt }: { prompt: string }) => ({ index: Number(new RegExp(`\\[(\\d+)\\] \\w+ "${text}"`).exec(prompt)?.[1] ?? -1), reason: "the same control" })) as LlmClient["object"],
    };
}

async function repairOn(p: ReturnType<typeof menuPhone>, spec: ReturnType<typeof specOf>, run: ScriptRun, llm: LlmClient, start: Pick<OpenDeviceOptions, "cleanStart" | "grantPermissions"> = {}) {
    const events: EngineEvent[] = [];
    // The rules without AI are switched off, so the AI double decides and the test reads one path.
    const ctx = { config: { LLM_DETERMINISTIC_REPAIR: "off" } as never, llm, emit: (e: EngineEvent) => events.push(e), openDevice: p.open };
    const tried: Array<ReturnType<typeof specOf>> = [];
    const result = await proposePhoneRepair({ ctx, spec, run, target: { appPackage: PKG, ...start }, rerun: async (s) => (tried.push(s as never), passed) });
    return { result, tried };
}

describe("the phone repair repeats the steps before the failing one", () => {
    it("starts the app as the project starts each test (clean data, permissions), and suggests nothing when that fails", async () => {
        const spec = specOf([{ action: "click", locator: settings, description: "" }, { action: "click", locator: nextOld, description: "" }]);
        const start = { cleanStart: true, grantPermissions: ["android.permission.CAMERA"] };
        const p = menuPhone({ rowAtTop: true });
        expect((await repairOn(p, spec, failedAt(1, MISSING), picks("Continue"), start)).result.status).toBe("proposed");
        expect(p.opened[0]).toMatchObject(start);
        const plain = menuPhone({ rowAtTop: true });
        await repairOn(plain, spec, failedAt(1, MISSING), picks("Continue"));
        expect(Object.keys(plain.opened[0]!)).not.toEqual(expect.arrayContaining(["cleanStart"]));
        const broken = menuPhone({ rowAtTop: true });
        broken.session.act = async () => ({ ok: false, error: "The app's data could not be cleared on the phone." });
        const { result, tried } = await repairOn(broken, spec, failedAt(1, MISSING), picks("Continue"), start);
        expect(result).toEqual({ status: "none", reason: "the app could not be started the way the test starts it (The app's data could not be cleared on the phone.)" });
        expect(tried).toEqual([]);
    });

    it("scrolls to a list row the test scrolls to, as every written journey does before tapping a row", async () => {
        const p = menuPhone();
        const spec = specOf([{ action: "press", key: "device:scroll-to", locator: settings, description: "Scroll until “Settings” shows" }, { action: "click", locator: settings, description: "" }, { action: "click", locator: nextOld, description: "" }]);
        const { result } = await repairOn(p, spec, failedAt(2, MISSING), picks("Continue"));
        expect(result.status, result.status === "none" ? result.reason : "").toBe("proposed");
        expect(p.acts).toContainEqual({ kind: "scroll", direction: "down" });
    });

    it("swipes the way the test does: a swipe up moves the finger up, which scrolls down", async () => {
        const p = menuPhone();
        const spec = specOf([{ action: "press", key: "device:swipe:up", description: "" }, { action: "click", locator: settings, description: "" }, { action: "click", locator: nextOld, description: "" }]);
        const { result } = await repairOn(p, spec, failedAt(2, MISSING), picks("Continue"));
        expect(result.status, result.status === "none" ? result.reason : "").toBe("proposed");
        expect(p.acts).not.toContainEqual({ kind: "scroll", direction: "up" });
    });

    it("types a new value for {{unique}}, as each run of the test does (the explorer's e-mail is test+{{unique}}@example.com)", async () => {
        const p = menuPhone();
        const spec = specOf([{ action: "fill", locator: { by: "testId", value: "email" }, value: "test+{{unique}}@example.com", description: "" }, { action: "press", key: "device:scroll-to", locator: settings, description: "" }, { action: "click", locator: settings, description: "" }, { action: "click", locator: nextOld, description: "" }]);
        const { result } = await repairOn(p, spec, failedAt(3, MISSING), picks("Continue"));
        expect(result.status, result.status === "none" ? result.reason : "").toBe("proposed");
        const typed = p.acts.find((a): a is Extract<DeviceAction, { kind: "type" }> => a.kind === "type");
        expect(typed?.text).toMatch(/^test\+\d+@example\.com$/);
    });
});

describe("a renamed list row", () => {
    const SCROLL_MISSING = 'scrollIntoView: locator (-android uiautomator=new UiSelector().text("Settings")) did not become visible after 10 down swipe attempt(s)';
    const spec = specOf([{ action: "press", key: "device:scroll-to", locator: settings, description: "Scroll until “Settings” shows" }, { action: "click", locator: settings, description: "" }]);

    it("is repaired when the step that scrolls to it is the one that failed, and the scroll and the tap both get the new row", async () => {
        const p = menuPhone({ rowWord: "Preferences", rowAtTop: true });
        const { result, tried } = await repairOn(p, spec, failedAt(0, SCROLL_MISSING), picks("Preferences"));
        expect(result.status, result.status === "none" ? result.reason : "").toBe("proposed");
        if (result.status !== "proposed") return;
        expect(result.proposal.stepIndex).toBe(0);
        // The test was tried with both steps on the new row, and applying the suggestion changes both.
        const both = (s: ReturnType<typeof specOf>) => s.steps.slice(0, 2).map((x) => ("locator" in x ? x.locator?.value : undefined));
        const row = result.proposal.newLocator.value;
        expect(row).toMatch(/row_settings|Preferences/);
        expect(both(tried[0]!)).toEqual([row, row]);
        const applied = applyLocator(spec, 0, result.proposal.oldLocator, result.proposal.newLocator);
        expect(applied.ok && both(applied.spec)).toEqual([row, row]);
    });
});

// ── a crash late in a long exploration ──────────────────────────────────────

/** A home screen of items, each opening its own page of eight buttons that stay there; tapping "Item 45" or "Item 50" crashes the app (once each). */
function longApp(): { app: AppDef; crashOn: Set<string> } {
    const items = 55;
    const crashOn = new Set(["Item 45", "Item 50"]);
    const screens: AppDef["screens"] = {
        home: { activity: "HomeActivity", els: () => [{ text: "Home", id: "toolbar_title" }, ...Array.from({ length: items }, (_, k): El => ({ text: `Item ${k + 1}`, id: `item_${k + 1}`, tap: `page${k + 1}`, bounds: [0, 40 + (k % 14) * 40, 360, 76 + (k % 14) * 40] }))] },
    };
    for (let k = 1; k <= items; k++) screens[`page${k}`] = { activity: `Page${k}Activity`, els: () => [{ text: `Page ${k}`, id: "toolbar_title" }, ...Array.from({ length: 8 }, (_, j): El => ({ text: `Option ${j + 1}`, id: `option_${j + 1}`, tap: () => undefined }))] };
    return { app: { pkg: PKG, start: "home", screens }, crashOn };
}

describe("a crash late in a long exploration", () => {
    it("keeps the steps that led to it, also after the exploration took hundreds of steps", async () => {
        const { app, crashOn } = longApp();
        const device = new MemoryDevice(app);
        let pending: AppCrash[] = [];
        let last: ScreenSnapshot | undefined;
        const session: DeviceSession = {
            kind: "local",
            deviceName: "memory",
            snapshot: async (x) => (last = await device.snapshot(x)),
            act: async (a, x) => {
                const word = a.kind === "tap" ? last?.elements.find((e) => e.index === a.index)?.text : undefined;
                const r = await device.act(a, x);
                if (r.snapshot) last = r.snapshot;
                if (word && crashOn.delete(word)) pending = [{ kind: "crash", package: PKG, exception: `java.lang.IllegalStateException: ${word} is null`, stack: [], at: 1 }];
                return r;
            },
            close: async () => device.close(),
            health: { crashes: async () => [pending, (pending = [])][0]!, coldStart: async () => ({ measure: { totalMs: 500, launchState: "COLD" } }), densityDpi: async () => 160 },
        };
        const events: EngineEvent[] = [];
        const llm = { modelName: "scripted", model: {} as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: async () => ({}) } as unknown as LlmClient;
        const ctx: EngineContext = { config: {} as never, llm, emit: (e) => events.push(e) };
        const q = new QualityCollector({ ctx, session });
        await explore({ ctx, session, appPackage: PKG, credentialsGiven: false, allowDataChanges: false, quality: q.hooks(), strategy: "map", depth: "thorough", limits: { maxScreens: 400, maxActions: 1000, plateauActions: 400 } }, new ModelBudget(0));
        const late = q.crashes.find((c) => c.crash.exception.includes("Item 50"));
        expect(late, "the second crash was recorded").toBeDefined();
        expect(late!.steps.at(-1)).toMatch(/Item 50/);
    });
});

// ── several phones at once ──────────────────────────────────────────────────

describe("phone tests on two connected phones at once", () => {
    it("install the app file on each phone before its start-up time is measured", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r8-parallel-"));
        try {
            const adbLog = path.join(tmp, "adb.jsonl");
            const apk = path.join(tmp, "app.apk");
            fs.writeFileSync(apk, "not really an app");
            const sourceEnv: NodeJS.ProcessEnv = { AITP_ADB_PATH: path.join(REPO_ROOT, "tests/fixtures/fake-adb.mjs"), AITP_FAKE_STATE: path.join(tmp, "state.json"), AITP_FAKE_ADB_LOG: adbLog, AITP_FAKE_DEVICES: "both", TAQWRIGHT_HOME: path.join(tmp, "no-taqwright"), ANDROID_HOME: "", ANDROID_AVD_HOME: path.join(tmp, "no-avd") };
            const scripts = ["MOB-001", "MOB-002"].map((id) => ({ testId: id, filename: `${id}.mobile.spec.ts`, content: `// ${id}\n// phone-check: start-up\n` }));
            await runMobileScripts(path.join(tmp, "scratch"), scripts, { target: { appPackage: PKG, apkPath: apk }, avd: "Fake_AVD", sourceEnv, cliPath: path.join(REPO_ROOT, "tests/fixtures/fake-taqwright.mjs"), manageEmulator: false, parallel: 2 });
            const calls = fs.readFileSync(adbLog, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as string[]).join(" "));
            for (const serial of ["emulator-5554", "R58M12ABCDE"]) {
                const install = calls.findIndex((c) => c.startsWith(`-s ${serial} install`));
                const timed = calls.findIndex((c) => c.startsWith(`-s ${serial} shell am start`) && c.includes("-W"));
                expect(install, `${serial} got the app file`).toBeGreaterThanOrEqual(0);
                expect(timed, `${serial} was timed`).toBeGreaterThan(install);
            }
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

// ── a crash check run with other tests ──────────────────────────────────────

describe("a crash check test run together with other tests", () => {
    it("owns the crash it repeats, also when another test of the run failed for its own reason", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r8-crash-"));
        try {
            const state = path.join(tmp, "state.json");
            const sourceEnv: NodeJS.ProcessEnv = { ...process.env, AITP_ADB_PATH: path.join(REPO_ROOT, "tests/fixtures/fake-adb.mjs"), AITP_FAKE_STATE: state, AITP_FAKE_DEVICES: "emulator", TAQWRIGHT_HOME: path.join(tmp, "no-taqwright") };
            /** What the phone logs when the app crashes (as `logcat -v epoch` lines, read by the fake adb). */
            const crashOnPhone = () => {
                const t = (Date.now() / 1000 + 1).toFixed(3);
                const at = (m: string) => `${t}  5000  5000 E AndroidRuntime: ${m}`;
                const cur = JSON.parse(fs.readFileSync(state, "utf8")) as { log?: string[] };
                fs.writeFileSync(state, JSON.stringify({ ...cur, log: [...(cur.log ?? []), at("FATAL EXCEPTION: main"), at(`Process: ${PKG}, PID: 5000`), at("java.lang.IllegalStateException: Cart is null"), at("\tat com.example.shop.CartActivity.onCreate(CartActivity.java:42)")] }));
            };
            // The fake writes its state only when a command changes it, so the phone is set up here (as fake-adb.mjs freshState).
            fs.writeFileSync(state, JSON.stringify({ devices: [{ serial: "emulator-5554", state: "device", emulator: true, avd: "Fake_AVD" }], installed: [PKG], fg: null, app: null, dumps: 0, injected: [], typed: [], taps: [], killed: false, log: [] }));
            const scripts = [
                { testId: "MOB-001", filename: "MOB-001.mobile.spec.ts", content: "// MOB-001\n// phone-check: crash\n" },
                { testId: "MOB-002", filename: "MOB-002.mobile.spec.ts", content: "// MOB-002\n" },
            ];
            const runs = await withPhoneChecks({ scripts, target: { appPackage: PKG }, sourceEnv, serial: "emulator-5554" }, async (batch) =>
                batch.map((s): ScriptRun => {
                    // The crash check repeats the steps that crash the app (its last step, a wait, still passes); the other test fails on its own.
                    if (s.testId === "MOB-001") crashOnPhone();
                    return s.testId === "MOB-001" ? { ...passed, testId: s.testId } : { ...failedAt(0, MISSING), testId: s.testId };
                }),
            );
            expect(runs[0]!.status).toBe("failed");
            expect(runs[0]!.error).toMatch(new RegExp(`^${PHONE_CRASH_PREFIX}java.lang.IllegalStateException: Cart is null`));
            expect(runs[1]!.error).toBe(MISSING);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
