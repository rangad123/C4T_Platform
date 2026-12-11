/**
 * The browser preflight (src/engine/preflight/browser.ts): the five chained checks judge the browser a run really launches.
 *
 * Folders the checks see come from PLAYWRIGHT_BROWSERS_PATH and XDG_CACHE_HOME set here, pointing at temporary folders, except the good path
 * and the "runner's browser" case, which use Playwright's own Chromium already installed for this checkout (skipped when it is not).
 * Launches are headless and started by the check itself; only that browser is closed. The user's Chrome or Edge is never used.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { BROWSER_CHECKS, BROWSER_PROVISIONERS, BROWSER_REQUIREMENTS, browserReady, forgetLaunches, missingLibraries, resolveChromium, satisfiesCaret } from "../../../src/engine/preflight/browser.js";
import type { CheckOutcome, PreflightInput } from "../../../src/engine/preflight/types.js";

const saved = { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `pf2-${name}-`));
const input = (o: Partial<PreflightInput> = {}): PreflightInput => ({ agentId: "responsive-ui", mode: "generate", targets: ["web"], platforms: ["web"], options: {}, headless: true, ...o });
const req = (id: string) => BROWSER_REQUIREMENTS.find((r) => r.id === id)!;
const check = (id: string, i: PreflightInput): Promise<CheckOutcome> => BROWSER_CHECKS[id]!(req(id), i, new AbortController().signal);

/** The real cache's Chromium (the folder this checkout's runs use when nothing is set), found before any test changes the env. */
let real: { shell?: string; full?: string } = {};
beforeAll(() => {
    real = { shell: resolveChromium(undefined, true).exe, full: resolveChromium(undefined, false).exe };
});
afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    forgetLaunches();
});

function emptyCaches() {
    process.env.PLAYWRIGHT_BROWSERS_PATH = tmp("empty");
    process.env.XDG_CACHE_HOME = tmp("xdg");
}

describe("declarations", () => {
    it("chains the five checks in order and declares Firefox and WebKit only for runs that ask for them", () => {
        const ids = BROWSER_REQUIREMENTS.map((r) => r.id);
        expect(ids.slice(0, 5)).toEqual(["browser.package", "browser.binary", "browser.executable", "browser.os-deps", "browser.launch"]);
        expect(req("browser.launch").after).toEqual(["browser.os-deps"]);
        expect(req("browser.os-deps").provision).toBeUndefined(); // system packages need sudo: never automatic
        for (const r of BROWSER_REQUIREMENTS) {
            expect(BROWSER_CHECKS[r.check]).toBeTypeOf("function");
            if (r.provision) expect(BROWSER_PROVISIONERS[r.provision]).toBeTypeOf("function");
        }
        const ff = req("browser.engine.firefox");
        expect(ff.condition!.applies(input({ options: { variants: ["firefox"] } }))).toBe(true);
        expect(ff.condition!.applies(input({ options: { variants: ["phone-375"] } }))).toBe(false);
    });

    it("reads ldd's missing libraries and the caret range", () => {
        expect(missingLibraries("\tlinux-vdso.so.1 (0x7)\n\tlibnss3.so => not found\n\tlibc.so.6 => /lib/libc.so.6 (0x1)\n\tlibgbm.so.1 => not found\n")).toEqual(["libnss3.so", "libgbm.so.1"]);
        expect(missingLibraries("\tlibc.so.6 => /lib/libc.so.6 (0x1)\n")).toEqual([]);
        expect(satisfiesCaret("1.65.0", "^1.65.0")).toBe(true);
        expect(satisfiesCaret("1.66.2", "^1.65.0")).toBe(true);
        expect(satisfiesCaret("1.64.9", "^1.65.0")).toBe(false);
        expect(satisfiesCaret("2.0.0", "^1.65.0")).toBe(false);
    });

    it("finds the pinned Playwright package", async () => {
        const r = await check("browser.package", input());
        expect(r.status).toBe("pass");
        expect(r.detected).toMatch(/^Playwright 1\.\d+\.\d+$/);
    });
});

describe("missing or misplaced Chromium", () => {
    it("an empty browser folder: Chromium is missing, browserReady says so, and the fix is Playwright's installer", async () => {
        emptyCaches();
        expect(browserReady("chromium")).toBe(false);
        const r = await check("browser.binary", input());
        expect(r.status).toBe("fail");
        expect(r.failure ?? "missing").toBe("missing");
        expect(r.reason).toMatch(/not installed for this Playwright/);
        expect(r.remediation).toMatch(/npx playwright install chromium/);
        expect(r.reason).not.toContain(os.tmpdir()); // no paths in what reaches the platform
    });

    it("a wrong cache path: the usual folder has Chromium but PLAYWRIGHT_BROWSERS_PATH points elsewhere", async () => {
        const usual = tmp("usual");
        const shell = resolveChromium(undefined, true, { PLAYWRIGHT_BROWSERS_PATH: usual }).folder!;
        fs.mkdirSync(path.join(usual, "ms-playwright", shell), { recursive: true });
        fs.writeFileSync(path.join(usual, "ms-playwright", shell, "INSTALLATION_COMPLETE"), "");
        process.env.XDG_CACHE_HOME = usual;
        process.env.PLAYWRIGHT_BROWSERS_PATH = tmp("elsewhere");
        const r = await check("browser.binary", input());
        expect(r.status).toBe("fail");
        expect(r.reason).toMatch(/usual folder.*PLAYWRIGHT_BROWSERS_PATH/);
    });

    it("only another revision is there: incompatible, naming both revisions", async () => {
        emptyCaches();
        const dir = process.env.PLAYWRIGHT_BROWSERS_PATH!;
        const want = resolveChromium(undefined, true).folder!.split("-").pop()!;
        fs.mkdirSync(path.join(dir, "chromium_headless_shell-1243"));
        fs.writeFileSync(path.join(dir, "chromium_headless_shell-1243", "INSTALLATION_COMPLETE"), "");
        const r = await check("browser.binary", input());
        expect(r).toMatchObject({ status: "fail", failure: "incompatible", reason: `Chromium 1243 is there; this Playwright needs ${want}.` });
    });

    it("an unfinished download (no INSTALLATION_COMPLETE) is not counted", async () => {
        emptyCaches();
        const folder = resolveChromium(undefined, true).folder!;
        fs.mkdirSync(path.join(process.env.PLAYWRIGHT_BROWSERS_PATH!, folder, "chrome-headless-shell-linux64"), { recursive: true });
        expect(browserReady("chromium")).toBe(false);
        expect((await check("browser.binary", input())).reason).toMatch(/only partly downloaded/);
    });

    it("the runner's chosen browser is never replaced by a Chromium download", async () => {
        const r = await BROWSER_PROVISIONERS["browser.install"]!(req("browser.binary"), input({ browserChoice: { channel: "chrome", executablePath: "/nowhere/chrome" } }), new AbortController().signal, () => undefined);
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/installed browser/);
    });
});

describe("a program that is there but cannot start", () => {
    it("not executable by this user", async () => {
        const file = path.join(tmp("noexec"), "chrome");
        fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
        const i = input({ browserChoice: { executablePath: file } });
        expect((await check("browser.binary", i)).status).toBe("pass");
        expect(browserReady("chromium", { executablePath: file })).toBe(false);
        expect((await check("browser.executable", i)).reason).toMatch(/not allowed to start it/);
    });

    it.skipIf(process.platform === "win32")("a launch failure from missing libraries is reported as browser dependencies, with the sudo remediation and diagnostics", async () => {
        const file = path.join(tmp("libs"), "chrome");
        fs.writeFileSync(file, "#!/bin/sh\necho 'chrome: error while loading shared libraries: libnss3.so: cannot open shared object file' >&2\nexit 127\n", { mode: 0o755 });
        const r = await check("browser.launch", input({ browserChoice: { executablePath: file } }));
        expect(r.status).toBe("fail");
        expect(r.reason).toMatch(/system libraries it needs are missing/);
        expect(r.remediation).toMatch(/sudo npx playwright install-deps chromium/);
        expect(r.diagnostics).toMatch(/shared libraries/);
    }, 60_000);

    it.skipIf(process.platform === "win32")("any other launch failure is a plain 'could not start', never a pass", async () => {
        const file = path.join(tmp("crash"), "chrome");
        fs.writeFileSync(file, "#!/bin/sh\necho 'boom' >&2\nexit 1\n", { mode: 0o755 });
        const r = await check("browser.launch", input({ browserChoice: { executablePath: file } }));
        expect(r).toMatchObject({ status: "fail", owner: "platform" });
        expect(r.reason).toMatch(/could not start\.$/);
    }, 60_000);
});

describe.skipIf(process.platform === "win32")("real launches (Playwright's installed Chromium)", () => {
    it("good path: all five checks pass in Playwright's headless shell, and a second launch is remembered", async (ctx) => {
        if (!real.shell) ctx.skip();
        const i = input();
        for (const id of ["browser.package", "browser.binary", "browser.executable", "browser.os-deps"]) expect((await check(id, i)).status, id).toBe("pass");
        expect(browserReady("chromium")).toBe(true);
        const first = await check("browser.launch", i);
        expect(first.status).toBe("pass");
        expect(first.detected).toMatch(/headless shell\) \d+\.\d+.* started$/);
        const t = Date.now();
        const again = await check("browser.launch", i);
        expect(again.detected).toMatch(/checked in the last 10 minutes/);
        expect(Date.now() - t).toBeLessThan(200);
    }, 90_000);

    it("the runner's browser is chosen: Playwright's folder is empty, yet the chosen program is ready and starts (the root cause)", async (ctx) => {
        if (!real.full) ctx.skip();
        emptyCaches();
        const choice = { executablePath: real.full! }; // stands in for the runner's Chrome or Edge, as useChromium receives it
        expect(browserReady("chromium")).toBe(false);
        expect(browserReady("chromium", choice)).toBe(true);
        const i = input({ browserChoice: choice });
        for (const id of ["browser.binary", "browser.executable", "browser.os-deps"]) expect((await check(id, i)).status, id).toBe("pass");
        const r = await check("browser.launch", i);
        expect(r.status).toBe("pass");
        expect(r.detected).toMatch(/runner's browser \d+\./);
    }, 90_000);
});
