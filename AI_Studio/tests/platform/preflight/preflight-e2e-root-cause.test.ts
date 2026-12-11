/**
 * PF6 regression for ROOT-CAUSE.md (.scratch/preflight-responsive): the Responsive UI agent recorded every phone and tablet size as
 * "Chromium isn't installed on the computer that runs the platform" on a runner whose browser was the computer's own Chrome or Edge,
 * and on a machine that has only Playwright's headless shell, without ever starting a script. Fails at base 3bbd691e (cases B and C).
 *
 * Requirement (CONTRACT §0, §5): whether a size can run is judged from the browser that will actually be launched where the agent runs:
 * the runner's choice when set, else Playwright's headless shell for a headless run, else full Chromium.
 * A truly missing browser (case D) stays "unavailable", and its sentence points at the computer that runs this agent, not "the platform".
 *
 * No browser is started: the executor is a stand-in, so only the availability judgement is under test.
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/preflight/preflight-e2e-root-cause.test.ts
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const CHILD = path.join(ROOT, "tests/fixtures/preflight/variants-detect-child.ts");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const REV = (JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/playwright-core/browsers.json"), "utf8")) as { browsers: Array<{ name: string; revision: string }> }).browsers.find((b) => b.name === "chromium-headless-shell")!.revision;
const REAL_CACHE = process.env.PF6_REAL_BROWSERS ?? path.join(os.homedir(), ".cache/ms-playwright");

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf6-root-cause-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Result = { calls: string[][]; records: Array<{ variant: string; status: string; reason?: string }>; unavailable: Array<{ variant: string; reason: string }> };
function runChild(browsersPath: string, o: { choice?: { executablePath?: string; channel?: string }; headless?: boolean } = {}): Result {
    const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsersPath, PF6_HEADLESS: o.headless === false ? "0" : "1" };
    delete env.INSTALLED_BROWSERS_OVERRIDE;
    if (o.choice) env.PF6_CHOICE = JSON.stringify(o.choice);
    else delete env.PF6_CHOICE;
    const out = execFileSync(TSX, [CHILD], { cwd: ROOT, env, encoding: "utf8", timeout: 90_000 });
    const line = out.split("\n").find((l) => l.startsWith("PF6_RESULT "));
    expect(line, out).toBeTruthy();
    return JSON.parse(line!.slice("PF6_RESULT ".length)) as Result;
}
const emptyDir = (name: string) => {
    const d = path.join(tmp, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
};
/** A stand-in for the runner's installed Chrome or Edge: an executable file outside Playwright's folder. */
function runnerBrowser(): string {
    const exe = path.join(emptyDir("runner-chrome"), "google-chrome");
    fs.writeFileSync(exe, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(exe, 0o755);
    return exe;
}

describe("root cause: size checks judge the browser that will really be launched", () => {
    it("B: a runner that uses its installed Chrome (no Playwright Chromium on disk) runs the phone and tablet sizes", () => {
        const r = runChild(emptyDir("b-empty"), { choice: { executablePath: runnerBrowser() } });
        expect(r.records.filter((x) => x.status === "unavailable"), JSON.stringify(r.records)).toEqual([]);
        expect(r.calls.flat().sort()).toEqual(["phone-375", "tablet-768"]);
        expect(r.records.map((x) => `${x.variant} ${x.status}`).sort()).toEqual(["phone-375 passed", "tablet-768 passed"]);
    });

    it("C: a machine with only Playwright's headless shell runs the sizes headless", () => {
        const dir = emptyDir("c-shell-only");
        const shell = path.join(REAL_CACHE, `chromium_headless_shell-${REV}`);
        expect(fs.existsSync(path.join(shell, "INSTALLATION_COMPLETE")), `this test needs ${shell}`).toBe(true);
        fs.symlinkSync(shell, path.join(dir, `chromium_headless_shell-${REV}`));
        const r = runChild(dir, { headless: true });
        expect(r.records.filter((x) => x.status === "unavailable"), JSON.stringify(r.records)).toEqual([]);
        expect(r.calls.flat().sort()).toEqual(["phone-375", "tablet-768"]);
    });

    it("D: with no browser at all the sizes stay could-not-run, named against the computer that runs this agent, and nothing is run", () => {
        const r = runChild(emptyDir("d-empty"), { headless: true });
        expect(r.calls).toEqual([]);
        expect(r.records.map((x) => `${x.variant} ${x.status}`).sort()).toEqual(["phone-375 unavailable", "tablet-768 unavailable"]);
        for (const x of r.records) {
            expect(x.reason).toMatch(/isn't available on the computer that runs this agent/);
            expect(x.reason).not.toMatch(/computer that runs the platform/);
        }
    });
});
