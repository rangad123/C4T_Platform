/**
 * Phone app file checks (mobile/quality/app-file.ts): the binary AndroidManifest.xml reader and each check, on small APKs built here (a tiny AXML
 * writer, fixtures/axml.ts), plus how a finding becomes a check test and is checked again in a run. No phone, no adb.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { appFileChecks, checkAppFile, readAxml } from "../../../src/engine/mobile/quality/app-file.js";
import { addAppFileChecks } from "../../../src/engine/mobile/quality/explore.js";
import { appFileReason, phoneCheckMarker, phoneChecksOf, phoneQualityFinding, phoneQualitySeverity, TAG_APP_FILE } from "../../../src/engine/mobile/quality/findings.js";
import { withPhoneChecks } from "../../../src/engine/mobile/quality/run-checks.js";
import type { MobileAppModel, PhonePlan } from "../../../src/engine/mobile/explore/types.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { taqwrightGenerator } from "../../../src/engine/generators/taqwright.js";
import { android, axml, type El, type Value } from "../../fixtures/axml.js";
import { planFamilies } from "../../../src/engine/planning/preview.js";
import { assessSeverity } from "../../../src/engine/validation/severity.js";

const manifest = (app: Array<[string, Value, number?]>, components: El[] = []): El => ({ name: "manifest", attrs: [["package", "com.example.shop"]], children: [{ name: "application", attrs: app, children: components }] });
const SAFE_APP: Array<[string, Value, number?]> = [android("allowBackup", false)];
const apk = (m: El, more: Record<string, Uint8Array> = {}) => zipSync({ "AndroidManifest.xml": axml(m), ...more });
const messages = async (bytes: Uint8Array) => (await checkAppFile(bytes)).map((i) => `[${i.severity}] ${i.message}`);
const launcher: El = { name: "intent-filter", children: [{ name: "action", attrs: [android("name", "android.intent.action.MAIN")] }] };
const viewFilter: El = { name: "intent-filter", children: [{ name: "action", attrs: [android("name", "android.intent.action.VIEW")] }] };

describe("the binary manifest reader", () => {
    const m = manifest([android("debuggable", true), android("allowBackup", false), android("name", ".ShopApp")], [{ name: "activity", attrs: [android("name", ".Main"), android("exported", true)], children: [launcher] }]);

    for (const [label, o] of [["UTF-16 strings", {}], ["UTF-8 strings", { utf8: true }]] as const) {
        it(`reads elements, nesting, booleans and strings (${label})`, () => {
            const els = readAxml(axml(m, o));
            expect(els.map((e) => [e.name, e.parent])).toEqual([["manifest", -1], ["application", 0], ["activity", 1], ["intent-filter", 2], ["action", 3]]);
            expect(els[1]!.attrs).toEqual({ debuggable: true, allowBackup: false, name: ".ShopApp" });
            expect(els[4]!.attrs.name).toBe("android.intent.action.MAIN");
        });
    }

    it("names android attributes by their resource id when the build emptied their names", () => {
        const els = readAxml(axml(m, { hideNames: true }));
        expect(els[1]!.attrs).toEqual({ debuggable: true, allowBackup: false, name: ".ShopApp" });
    });

    it("refuses what is not binary XML", () => {
        expect(() => readAxml(new TextEncoder().encode("<manifest/>"))).toThrow(/not a binary XML/);
    });
});

describe("app file checks", () => {
    it("a safe app file has no problems", async () => {
        expect(await checkAppFile(apk(manifest(SAFE_APP, [{ name: "activity", attrs: [android("name", ".Main"), android("exported", true)], children: [launcher] }])))).toEqual([]);
    });

    it("debugging on is high", async () => {
        expect(await messages(apk(manifest([...SAFE_APP, android("debuggable", true)])))).toEqual(["[high] The app file allows debugging (android:debuggable). Release builds should turn this off."]);
        expect(await checkAppFile(apk(manifest([...SAFE_APP, android("debuggable", false)])))).toEqual([]);
    });

    it("backups not turned off is low, also when allowBackup is left out", async () => {
        for (const app of [[], [android("allowBackup", true)]]) expect(await messages(apk(manifest(app)))).toEqual([expect.stringMatching(/^\[low\] The app file does not turn off backups/)]);
    });

    it("unencrypted http is medium: usesCleartextTraffic, or a network security config's base-config", async () => {
        expect(await messages(apk(manifest([...SAFE_APP, android("usesCleartextTraffic", true)])))).toEqual([expect.stringMatching(/^\[medium\] .*android:usesCleartextTraffic/)]);
        const config = (inner: string) => axml({ name: "network-security-config", children: [{ name: inner, attrs: [["cleartextTrafficPermitted", true]] }] });
        expect(await messages(apk(manifest(SAFE_APP), { "res/xml/a1.xml": config("base-config") }))).toEqual([expect.stringMatching(/^\[medium\] .*base-config cleartextTrafficPermitted/)]);
        // Cleartext for named addresses only (domain-config) is a choice, not flagged.
        expect(await checkAppFile(apk(manifest(SAFE_APP), { "res/xml/a1.xml": config("domain-config") }))).toEqual([]);
    });

    it("parts open to other apps with no permission are low and named; guarded ones, the launcher and unexported ones are not", async () => {
        const comps: El[] = [
            { name: "activity", attrs: [android("name", ".Main")], children: [launcher] },
            { name: "activity", attrs: [android("name", ".Deep")], children: [viewFilter] },
            { name: "service", attrs: [android("name", ".Sync"), android("exported", true)] },
            { name: "receiver", attrs: [android("name", ".Guarded"), android("exported", true), android("permission", "com.example.PERM")] },
            { name: "provider", attrs: [android("name", ".Files"), android("exported", false)], children: [viewFilter] },
            { name: "provider", attrs: [android("name", ".Data")] },
        ];
        expect(await messages(apk(manifest(SAFE_APP, comps)))).toEqual(["[low] 2 parts of the app can be opened by other apps with no permission (exported, no android:permission): .Deep, .Sync. Check that each is meant to be open to other apps."]);
        // A permission on the application covers its parts.
        expect(await checkAppFile(apk(manifest([...SAFE_APP, android("permission", "com.example.PERM")], comps)))).toEqual([]);
        const many = Array.from({ length: 12 }, (_, i): El => ({ name: "service", attrs: [android("name", `.S${i}`), android("exported", true)] }));
        expect((await messages(apk(manifest(SAFE_APP, many))))[0]).toMatch(/^\[low\] 12 parts .*\.S9 and 2 more\./);
    });

    it("a secret key in the code or resources is high and shown masked; keys meant to ship in apps and a bare key header are not", async () => {
        const key = "AKIA" + "Q3EXAMPLE7KEY12A";
        const pem = "-----BEGIN RSA PRIVATE KEY-----\n" + "M".repeat(64);
        const dex = new TextEncoder().encode(`dex\n035\0 const ${key} AIza${"x".repeat(35)} pk_live_abcdefghijkl -----BEGIN PRIVATE KEY----- `);
        const found = await checkAppFile(apk(manifest(SAFE_APP), { "classes.dex": dex, "resources.arsc": new TextEncoder().encode(`\0${pem}\0`) }));
        expect(found.map((i) => i.severity)).toEqual(["high", "high"]);
        expect(found[0]!.message).toBe("The app file holds what looks like a secret key (AKIA… (20 characters)) in classes.dex. Anyone can read it out of the app: check it, revoke it if it is real, and keep it on a server instead.");
        expect(found[1]!.message).toContain("(a private key) in resources.arsc");
        expect(JSON.stringify(found)).not.toContain(key);
        expect(JSON.stringify(found)).not.toContain("M".repeat(40));
    });

    it("a key stored as a .dex string is found when its length byte is a letter or a digit; a word in code that holds a key's start is not", async () => {
        // A .dex string is its length (one byte under 128) and then its characters: a 107-character key follows "k", a 56-character one "8".
        const stripe = "sk_live_" + "A1b2C3d4E5".repeat(10).slice(0, 99);
        const slack = "xoxb-" + "1234567890".repeat(6).slice(0, 51);
        const str = (s: string) => String.fromCharCode(s.length) + s + "\0";
        const dex = Buffer.from(`dex\n035\0${str(stripe)}${str(slack)}${str("risk_test_results_table")}`, "latin1");
        const found = await checkAppFile(apk(manifest(SAFE_APP), { "classes.dex": new Uint8Array(dex) }));
        expect(found.map((i) => i.message)).toEqual([
            "The app file holds what looks like a secret key (sk_l… (107 characters)) in classes.dex. Anyone can read it out of the app: check it, revoke it if it is real, and keep it on a server instead.",
            "The app file holds what looks like a secret key (xoxb… (56 characters)) in classes.dex. Anyone can read it out of the app: check it, revoke it if it is real, and keep it on a server instead.",
        ]);
    });

    it("an app file with no manifest is refused in plain words", async () => {
        await expect(checkAppFile(zipSync({ "classes.dex": new Uint8Array(4) }))).rejects.toThrow(/no AndroidManifest\.xml/);
    });

    it("the server keeps answering while a large app file is checked, and holds at most one more copy of the app file", async () => {
        // Bytes that compress about as well as app code, in files large enough to be unzipped off the main thread.
        let x = 1;
        const rnd = () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), x >>> 0);
        const code = (n: number) => {
            const b = new Uint8Array(n);
            for (let i = 0; i < n; i++) b[i] = i >= 8 && rnd() % 10 < 6 ? b[i - 8]! : rnd() & 255;
            return b;
        };
        const big = apk(manifest(SAFE_APP), Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`classes${i ? i + 1 : ""}.dex`, code(4_000_000)])));
        let last = performance.now();
        let longest = 0;
        let done = false;
        const tick = () => {
            longest = Math.max(longest, performance.now() - last);
            last = performance.now();
            if (!done) setImmediate(tick);
        };
        // fflate gives each worker a copy of the whole app file: an app of 80 MB with 8 code files grew the server by 750 MB at once.
        const live = new Set<Worker>();
        let most = 0;
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (this: Worker, ...a: Parameters<Worker["postMessage"]>) {
            // Its answer is the last thing a worker sends; fflate then stops it.
            if (!live.has(this)) this.once("message", () => live.delete(this));
            most = Math.max(most, live.add(this).size);
            return post.apply(this, a);
        };
        setImmediate(tick);
        const started = performance.now();
        try {
            expect(await appFileChecks(() => big)).toEqual({ issues: [] });
        } finally {
            Worker.prototype.postMessage = post;
        }
        done = true;
        tick();
        // Blocked, the longest wait is the whole check; unblocked, other work runs throughout.
        expect(longest).toBeLessThan((performance.now() - started) / 2);
        expect(most).toBe(1);
    });
});

describe("findings, check test and run", () => {
    const issues = [
        { severity: "low" as const, message: "Backups." },
        { severity: "high" as const, message: "Debugging." },
    ];
    const spec = (tags: string[] = []) => TestSpecSchema.parse({ testId: "MOB-001", title: "App file", kind: "mobile", platform: "android", category: "c", type: "security", priority: "low", steps: [{ action: "wait", ms: 1 }], tags, source: { scenarioId: "Q-01", origin: "exploration" } });

    it("the reason is a phone finding whose severity is its worst problem", () => {
        const reason = appFileReason(issues);
        expect(reason).toBe("Phone app file: 2 problems in the app file (.apk).\n- [low] Backups.\n- [high] Debugging.");
        expect(phoneQualityFinding({ kind: "mobile" }, { status: "failed", error: reason })).toBe(reason);
        expect(assessSeverity(spec(), "NEEDS_REVIEW", reason)).toMatchObject({ severity: "high" });
        expect(phoneQualitySeverity(appFileReason([issues[0]!]))).toMatchObject({ severity: "low" });
        expect(phoneQualitySeverity(appFileReason([{ severity: "medium", message: "x" }]))).toMatchObject({ severity: "medium" });
    });

    it("the check test carries a marker the runner reads", () => {
        const content = taqwrightGenerator.render(spec(["phone", TAG_APP_FILE]), { baseUrl: "android-app://x" }).content;
        expect(phoneCheckMarker(spec([TAG_APP_FILE]))).toContain("// phone-check: app-file");
        expect(phoneChecksOf(content)).toEqual({ accessibility: false, appFile: true });
    });

    const found: MobileAppModel = { appPackage: "com.example.shop", start: "S1", screens: [{ id: "S1", title: "Shop", package: "com.example.shop", kind: "start", elements: [], visits: 1, hasForm: false, scrollable: false }], edges: [], submits: [], signInNeeded: false, signedIn: false, skipped: [], stats: { actions: 1, modelCalls: 1, durationMs: 1, stoppedBecause: "done" } };

    it("a plan gets one app file check test and a family; a file that cannot be read becomes a note", () => {
        const phone: PhonePlan = { appPackage: "com.example.shop", appName: "Shop", ideas: [], dropped: [] };
        addAppFileChecks(phone, found, { issues });
        expect(phone.quality!.tests!.map((t) => [t.id, t.kind, t.title])).toEqual([["Q-01", "appFile", "The app file has safe release settings"]]);
        expect(phone.quality!.tests![0]!.reason).toMatch(/^Phone app file: 2 problems/);
        expect((phone.quality!.tests![0]!.draft as { tags: string[] }).tags).toContain(TAG_APP_FILE);
        const stored = { model: { mobile: found }, mobile: phone } as never;
        expect(planFamilies(stored, { targets: ["mobile"] } as never).map((f) => [f.id, f.count])).toEqual([["phoneAppFile", 1]]);

        const unread: PhonePlan = { appPackage: "com.example.shop", appName: "Shop", ideas: [], dropped: [] };
        addAppFileChecks(unread, found, { problem: "The app file could not be checked: bad zip" });
        expect(unread.quality!.tests).toEqual([]);
        expect(unread.quality!.notes).toEqual(["The app file could not be checked: bad zip"]);
    });

    it("a run of the check test reads the .apk again: problems fail it as a finding, a clean file passes", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-appfile-"));
        try {
            const file = path.join(dir, "app.apk");
            const content = taqwrightGenerator.render(spec(["phone", TAG_APP_FILE]), { baseUrl: "android-app://x" }).content;
            const run = (target: { appPackage: string; apkPath?: string }) =>
                withPhoneChecks({ scripts: [{ testId: "MOB-001", content } as never], target: target as never, sourceEnv: { AITP_ADB_PATH: path.join(dir, "no-adb") } }, async () => [{ testId: "MOB-001", status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] } as never]);
            fs.writeFileSync(file, apk(manifest([...SAFE_APP, android("debuggable", true)])));
            const [bad] = await run({ appPackage: "com.example.shop", apkPath: file });
            expect(bad).toMatchObject({ status: "failed", failedStepIndex: -1 });
            expect(bad!.error).toMatch(/^Phone app file: 1 problem in the app file \(\.apk\)\.\n- \[high\] The app file allows debugging/);
            fs.writeFileSync(file, apk(manifest(SAFE_APP)));
            const [good] = await run({ appPackage: "com.example.shop", apkPath: file });
            expect(good).toMatchObject({ status: "passed", notes: ["App file: no problems found in the .apk."] });
            const [none] = await run({ appPackage: "com.example.shop" });
            expect(none).toMatchObject({ status: "failed", error: expect.stringMatching(/this run has no \.apk/) });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
