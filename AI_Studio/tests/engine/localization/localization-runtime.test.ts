/**
 * The Localization engine in the two places that run it for real: under tsx (the server and the CLI; esbuild's keepNames wraps functions in
 * __name, which the page does not have) and as the runner kit bundles it. Each must find the German page's defect on the local fixture
 * site with no page failing. Browser tier.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript build script (no type declarations)
import { EXTERNAL, l10nFilesPlugin } from "../../../scripts/build-runner.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PROBE = path.join(ROOT, "tests/fixtures/l10n-probe.ts");
let tmp: string;
beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-l10n-run-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const lastLine = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!) as { findings: number; errors: string[] };

describe("a real scan", () => {
    it("works under tsx", () => {
        const r = spawnSync(process.execPath, [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), PROBE], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
        expect(r.status, r.stderr).toBe(0);
        const got = lastLine(r.stdout);
        expect(got.errors).toEqual([]);
        expect(got.findings).toBeGreaterThan(0);
    }, 150_000);

    it("works as the kit bundles it, with no function names kept", async () => {
        const esbuild = await import("esbuild");
        const dir = path.join(tmp, "kit");
        fs.mkdirSync(dir);
        fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
        await esbuild.build({ absWorkingDir: ROOT, entryPoints: [PROBE], outfile: path.join(dir, "probe.mjs"), bundle: true, platform: "node", format: "esm", target: "node24", external: EXTERNAL, plugins: [l10nFilesPlugin], logLevel: "silent", banner: { js: 'import { createRequire as __r } from "node:module"; if (typeof globalThis.require === "undefined") globalThis.require = __r(import.meta.url);' } });
        const r = spawnSync(process.execPath, ["probe.mjs"], { cwd: dir, encoding: "utf8", timeout: 120_000 });
        expect(r.status, r.stderr).toBe(0);
        const got = lastLine(r.stdout);
        expect(got.errors).toEqual([]);
        expect(got.findings).toBeGreaterThan(0);
    }, 150_000);
});
