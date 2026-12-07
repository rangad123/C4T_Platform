/**
 * Phone app file checks (mobile/quality/app-file.ts): the binary AndroidManifest.xml reader and each check, on small APKs built here (a tiny AXML
 * writer, fixtures/axml.ts), plus how a finding becomes a check test and is checked again in a run. No phone, no adb.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { checkAppFile, readAxml } from "../src/engine/mobile/quality/app-file.js";
import { addAppFileChecks } from "../src/engine/mobile/quality/explore.js";
import { appFileReason, phoneCheckMarker, phoneChecksOf, phoneQualityFinding, phoneQualitySeverity, TAG_APP_FILE } from "../src/engine/mobile/quality/findings.js";
import { withPhoneChecks } from "../src/engine/mobile/quality/run-checks.js";
import type { MobileAppModel, PhonePlan } from "../src/engine/mobile/explore/types.js";
import { TestSpecSchema } from "../src/engine/spec/schema.js";
import { taqwrightGenerator } from "../src/engine/generators/taqwright.js";
import { android, axml, type El, type Value } from "./fixtures/axml.js";
import { planFamilies } from "../src/engine/planning/preview.js";
import { assessSeverity } from "../src/engine/validation/severity.js";

const manifest = (app: Array<[string, Value, number?]>, components: El[] = []): El => ({ name: "manifest", attrs: [["package", "com.example.shop"]], children: [{ name: "application", attrs: app, children: components }] });
const SAFE_APP: Array<[string, Value, number?]> = [android("allowBackup", false)];
const apk = (m: El, more: Record<string, Uint8Array> = {}) => zipSync({ "AndroidManifest.xml": axml(m), ...more });
const messages = (bytes: Uint8Array) => checkAppFile(bytes).map((i) => `[${i.severity}] ${i.message}`);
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
    it("a safe app file has no problems", () => {
        expect(checkAppFile(apk(manifest(SAFE_APP, [{ name: "activity", attrs: [android("name", ".Main"), android("exported", true)], children: [launcher] }])))).toEqual([]);
    });

    it("debugging on is high", () => {
        expect(messages(apk(manifest([...SAFE_APP, android("debuggable", true)])))).toEqual(["[high] The app file allows debugging (android:debuggable). Release builds should turn this off."]);
        expect(checkAppFile(apk(manifest([...SAFE_APP, android("debuggable", false)])))).toEqual([]);
    });

    it("backups not turned off is low, also when allowBackup is left out", () => {
        for (const app of [[], [android("allowBackup", true)]]) expect(messages(apk(manifest(app)))).toEqual([expect.stringMatching(/^\[low\] The app file does not turn off backups/)]);
    });

    it("unencrypted http is medium: usesCleartextTraffic, or a network security config's base-config", () => {
        expect(messages(apk(manifest([...SAFE_APP, android("usesCleartextTraffic", true)])))).toEqual([expect.stringMatching(/^\[medium\] .*android:usesCleartextTraffic/)]);
        const config = (inner: string) => axml({ name: "network-security-config", children: [{ name: inner, attrs: [["cleartextTrafficPermitted", true]] }] });
        expect(messages(apk(manifest(SAFE_APP), { "res/xml/a1.xml": config("base-config") }))).toEqual([expect.stringMatching(/^\[medium\] .*base-config cleartextTrafficPermitted/)]);
        // Cleartext for named addresses only (domain-config) is a choice, not flagged.
        expect(checkAppFile(apk(manifest(SAFE_APP), { "res/xml/a1.xml": config("domain-config") }))).toEqual([]);
    });

    it("parts open to other apps with no permission are low and named; guarded ones, the launcher and unexported ones are not", () => {
        const comps: El[] = [
            { name: "activity", attrs: [android("name", ".Main")], children: [launcher] },
            { name: "activity", attrs: [android("name", ".Deep")], children: [viewFilter] },
            { name: "service", attrs: [android("name", ".Sync"), android("exported", true)] },
            { name: "receiver", attrs: [android("name", ".Guarded"), android("exported", true), android("permission", "com.example.PERM")] },
            { name: "provider", attrs: [android("name", ".Files"), android("exported", false)], children: [viewFilter] },
            { name: "provider", attrs: [android("name", ".Data")] },
        ];
        expect(messages(apk(manifest(SAFE_APP, comps)))).toEqual(["[low] 2 parts of the app can be opened by other apps with no permission (exported, no android:permission): .Deep, .Sync. Check that each is meant to be open to other apps."]);
        // A permission on the application covers its parts.
        expect(checkAppFile(apk(manifest([...SAFE_APP, android("permission", "com.example.PERM")], comps)))).toEqual([]);
        const many = Array.from({ length: 12 }, (_, i): El => ({ name: "service", attrs: [android("name", `.S${i}`), android("exported", true)] }));
        expect(messages(apk(manifest(SAFE_APP, many)))[0]).toMatch(/^\[low\] 12 parts .*\.S9 and 2 more\./);
    });

    it("a secret key in the code or resources is high and shown masked; keys meant to ship in apps and a bare key header are not", () => {
        const key = "AKIA" + "Q3EXAMPLE7KEY12A";
        const pem = "-----BEGIN RSA PRIVATE KEY-----\n" + "M".repeat(64);
        const dex = new TextEncoder().encode(`dex\n035\0 const ${key} AIza${"x".repeat(35)} pk_live_abcdefghijkl -----BEGIN PRIVATE KEY----- `);
        const found = checkAppFile(apk(manifest(SAFE_APP), { "classes.dex": dex, "resources.arsc": new TextEncoder().encode(`\0${pem}\0`) }));
        expect(found.map((i) => i.severity)).toEqual(["high", "high"]);
        expect(found[0]!.message).toBe("The app file holds what looks like a secret key (AKIA… (20 characters)) in classes.dex. Anyone can read it out of the app: check it, revoke it if it is real, and keep it on a server instead.");
        expect(found[1]!.message).toContain("(a private key) in resources.arsc");
        expect(JSON.stringify(found)).not.toContain(key);
        expect(JSON.stringify(found)).not.toContain("M".repeat(40));
    });

    it("an app file with no manifest is refused in plain words", () => {
        expect(() => checkAppFile(zipSync({ "classes.dex": new Uint8Array(4) }))).toThrow(/no AndroidManifest\.xml/);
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
