/**
 * PF6, brief §8 "Responsiveness agent tests", the environment half, through the whole chain: missing binary (and its recovery), missing OS
 * dependencies, a close that hangs, and the headless shell vs a visible run. The single checks (working Chromium, another revision, a
 * launch failure, a program this user may not run, the runner's own browser) are in tests/platform/preflight/preflight-browser.test.ts. Runs the real browser checks (CONTRACT §5: package, binary, executable,
 * OS dependencies, launch) through the real `runPreflight`, on machine layouts built in a temp folder.
 *
 * Expected values come from the brief §3 and CONTRACT §5: five separate checks; a launch is the proof, not a file; the browser judged is
 * the one that will be launched (the runner's choice, else the headless shell when headless, else full Chromium); OS libraries are never
 * installed automatically; recovery counts only after a passing re-check. Every failure here is the platform's, never the app's.
 *
 * Launches Chromium (the close case), so under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/preflight/preflight-e2e-browser.test.ts
 * Needs Playwright's Chromium and headless shell in ~/.cache/ms-playwright (PF6_REAL_BROWSERS overrides) and gcc for the OS-deps case.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { BROWSER_CHECKS, BROWSER_REQUIREMENTS, browserReady, forgetLaunches, setCloseTimeoutForTests } from "../../../src/engine/preflight/browser.js";
import { runPreflight } from "../../../src/engine/preflight/run.js";
import type { PreflightInput, PreflightResult, ProvisionAdapter } from "../../../src/engine/preflight/types.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const browsersJson = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/playwright-core/browsers.json"), "utf8")) as { browsers: Array<{ name: string; revision: string }> };
const SHELL_REV = browsersJson.browsers.find((b) => b.name === "chromium-headless-shell")!.revision;
const REAL = process.env.PF6_REAL_BROWSERS ?? path.join(os.homedir(), ".cache/ms-playwright");
const REAL_SHELL = path.join(REAL, `chromium_headless_shell-${SHELL_REV}`);

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf6-browser-"));
const savedPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
afterEach(() => {
    if (savedPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = savedPath;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const dir = (name: string) => {
    const d = path.join(tmp, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
};
const input = (o: Partial<PreflightInput> = {}): PreflightInput => ({ agentId: "responsive-ui", mode: "generate", targets: ["web"], platforms: ["web"], options: {}, headless: true, ...o });
const check = (inp: PreflightInput, provisioners: Record<string, ProvisionAdapter> = {}) => runPreflight(BROWSER_REQUIREMENTS, inp, BROWSER_CHECKS, provisioners, new AbortController().signal);
const res = (r: PreflightResult) => Object.fromEntries(r.items.map((i) => [i.id, i.result]));
const item = (r: PreflightResult, id: string) => r.items.find((i) => i.id === id)!;
/** Nothing here is ever a fault of the application under test, and nobody but the platform can fix it. */
const platformOnly = (r: PreflightResult) => {
    for (const i of r.items.filter((x) => !["ready", "not-needed", "skipped"].includes(x.result))) expect([i.id, i.owner]).toEqual([i.id, "platform"]);
    if (r.readiness === "blocked") expect(r.blockedBy).toBe("platform");
};

describe("Responsive UI agent environments", () => {

    it("a browser whose close hangs does not hang the run: the check stops the program it started and says so as a warning", async () => {
        process.env.PLAYWRIGHT_BROWSERS_PATH = REAL;
        forgetLaunches();
        setCloseTimeoutForTests(1); // no real close finishes in 1 ms: it stands in for a close that never returns
        try {
            const t = Date.now();
            const r = await check(input());
            const launch = item(r, "browser.launch");
            expect(r.readiness, JSON.stringify(r.items)).toBe("ready");
            expect(launch.result).toBe("ready");
            expect(launch.reason).toMatch(/did not close within .* stopped the program it had started/);
            const pid = Number(/killed process (\d+)/.exec(launch.diagnostics ?? "")?.[1]);
            expect(pid, launch.diagnostics).toBeGreaterThan(0);
            expect(() => process.kill(pid, 0), "the browser it started is gone").toThrow();
            expect(Date.now() - t).toBeLessThan(60_000);
        } finally {
            setCloseTimeoutForTests(10_000);
            forgetLaunches();
        }
    }, 120_000);

    it("missing Chromium binary: blocked before any launch, with Playwright's installer as the remedy", async () => {
        process.env.PLAYWRIGHT_BROWSERS_PATH = dir("empty");
        const r = await check(input());
        expect(r.readiness).toBe("blocked");
        expect(res(r)["browser.binary"]).toBe("missing");
        expect(res(r)["browser.launch"]).toBe("skipped");
        expect(item(r, "browser.binary").remediation).toMatch(/playwright install/);
        expect(item(r, "browser.binary").remediation).not.toMatch(/with-deps/);
        expect(item(r, "browser.binary").recovery).toEqual({ attempted: false });
        platformOnly(r);
    });

    it("missing binary, recoverable: the installer runs once, the binary is re-checked from disk, and the run is ready", async () => {
        const empty = dir("recover");
        process.env.PLAYWRIGHT_BROWSERS_PATH = empty;
        const provision = BROWSER_REQUIREMENTS.find((x) => x.id === "browser.binary")!.provision!;
        let runs = 0;
        // Stands in for Playwright's download: puts the real headless shell where the installer would.
        const installer: ProvisionAdapter = async () => {
            runs++;
            fs.symlinkSync(REAL_SHELL, path.join(empty, `chromium_headless_shell-${SHELL_REV}`));
            return { ok: true };
        };
        const r = await check(input(), { [provision]: installer });
        expect(runs).toBe(1);
        expect(item(r, "browser.binary").result).toBe("ready");
        expect(item(r, "browser.binary").recovery).toMatchObject({ attempted: true, ok: true });
    }, 120_000);

    it("missing binary, not recoverable: an installer that says 'ok' but leaves nothing on disk is a failed recovery", async () => {
        process.env.PLAYWRIGHT_BROWSERS_PATH = dir("liar");
        const provision = BROWSER_REQUIREMENTS.find((x) => x.id === "browser.binary")!.provision!;
        const r = await check(input(), { [provision]: async () => ({ ok: true }) });
        expect(item(r, "browser.binary").recovery).toMatchObject({ attempted: true, ok: false });
        expect(r.readiness).toBe("blocked");
        platformOnly(r);
    });

    it("missing OS browser dependencies: found from the executable's libraries, not installed automatically, the remedy is install-deps", async () => {
        // A real executable linked against a library that is then removed: ldd says "not found", exactly as for a missing libnss3.
        const d = dir("osdeps");
        fs.writeFileSync(path.join(d, "lib.c"), "int pf6_dep(void){return 0;}\n");
        fs.writeFileSync(path.join(d, "main.c"), "int pf6_dep(void);\nint main(void){return pf6_dep();}\n");
        execFileSync("gcc", ["-shared", "-fPIC", "-o", path.join(d, "libpf6missing.so"), path.join(d, "lib.c")]);
        execFileSync("gcc", ["-o", path.join(d, "chrome"), path.join(d, "main.c"), `-L${d}`, "-lpf6missing"]);
        fs.rmSync(path.join(d, "libpf6missing.so"));
        const r = await check(input({ browserChoice: { executablePath: path.join(d, "chrome") } }));
        expect(res(r)["browser.os-deps"]).toBe("missing");
        expect(item(r, "browser.os-deps").reason ?? item(r, "browser.os-deps").diagnostics).toMatch(/libpf6missing/);
        expect(item(r, "browser.os-deps").remediation).toMatch(/install-deps/);
        expect(item(r, "browser.os-deps").recovery).toEqual({ attempted: false });
        expect(res(r)["browser.launch"]).not.toBe("ready");
        expect(r.readiness).toBe("blocked");
        platformOnly(r);
    });
});

describe("runner vs worker: the browser judged is the one that will be launched", () => {

    it("headless shell only: ready for a headless run, not for a visible one", () => {
        const d = dir("shell-only");
        fs.symlinkSync(REAL_SHELL, path.join(d, `chromium_headless_shell-${SHELL_REV}`));
        process.env.PLAYWRIGHT_BROWSERS_PATH = d;
        expect(browserReady("chromium", undefined, true)).toBe(true);
        expect(browserReady("chromium", undefined, false)).toBe(false);
    });

    it("a chosen browser path that does not exist is not ready, whatever Playwright has on disk", () => {
        process.env.PLAYWRIGHT_BROWSERS_PATH = REAL;
        expect(browserReady("chromium", { executablePath: path.join(tmp, "no-such-chrome") }, true)).toBe(false);
        expect(browserReady("chromium", undefined, true)).toBe(true);
    });
});
