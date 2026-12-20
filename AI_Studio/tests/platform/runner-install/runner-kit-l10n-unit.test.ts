/**
 * The runner kit carries the vendored l10n engine (the Localization agent): bundled into the program, with the two files the engine reads
 * beside its own source put into the code, Playwright left to the kit's own install (one copy), and the licence notices of what it
 * brings. The bundled engine validates a configuration without a browser. No browser here.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript build script (no type declarations)
import { KIT_DEPENDENCIES, KIT_SINGLE_COPY, buildRunner, l10nFilesPlugin, EXTERNAL } from "../../../scripts/build-runner.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let tmp: string;
let kit: string;
const read = (n: string) => fs.readFileSync(path.join(kit, n), "utf8");

beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-kit-l10n-"));
    kit = path.join(tmp, "kit");
    await buildRunner({ outDir: kit });
}, 120_000);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("the kit with the l10n engine", () => {
    it("holds the engine inside task-child.mjs, with its two files as text and nothing read from a folder beside it", () => {
        const code = read("task-child.mjs");
        expect(code).toContain("l10n-report");
        expect(code).toContain("l10n.config.schema.json");
        expect(code).not.toMatch(/new URL\(["']\.\/(finder\.js|config\.schema\.json)["']/);
        // The page helper's text is in the code: its own header says where it comes from.
        expect(code).toMatch(/finderSource = ".*antonmedv|@medv\/finder|finder/);
        expect(code).not.toContain(ROOT);
        expect(fs.readdirSync(kit).sort()).toEqual(["LICENSES.txt", "manifest.json", "package-lock.json", "package.json", "record-child.mjs", "runner.mjs", "task-child.mjs"]);
    });

    it("keeps Playwright external, installed once by the kit, and puts no engine package in the kit's own dependencies", () => {
        const pkg = JSON.parse(read("package.json"));
        expect(Object.keys(pkg.dependencies).sort()).toEqual([...KIT_DEPENDENCIES].sort());
        expect(Object.keys(pkg.overrides)).toEqual([...KIT_SINGLE_COPY]);
        expect(JSON.stringify(pkg)).not.toMatch(/@l10n/);
        const code = read("task-child.mjs");
        expect(code).toMatch(/from "playwright"/);
        expect(code).not.toMatch(/^var .*chromium\.launch\b.*executablePath/m);
        expect(EXTERNAL).toContain("playwright");
    });

    it("carries the licence notices of the packages and of the code the engine adapted", () => {
        const text = read("LICENSES.txt");
        for (const n of ["ipaddr.js", "csv-parse", "gettext-parser", "fast-xml-parser", "@formatjs/icu-messageformat-parser", "@humanwhocodes/momoa", "@nodable/entities"]) expect(text, n).toContain(`=== ${n} ===`);
        for (const n of ["LocalePass", "pangaea", "shipi18n", "finder"]) expect(text, n).toContain(`l10n engine, adapted code: ${n}`);
        expect(text).toMatch(/Apache License/);
    });
});

describe("the engine as the kit bundles it", () => {
    it("reaches its configuration check with the schema inside the bundle: an invalid configuration is a ConfigError listing every problem, no browser started", () => {
        const dir = fs.mkdtempSync(path.join(tmp, "smoke-"));
        fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
        fs.writeFileSync(
            path.join(dir, "entry.ts"),
            `import { runScan, ConfigError } from "@l10n/report";
try { await runScan({ config: { url: "http://127.0.0.1:1/", locales: ["en"] }, outDir: "/nonexistent-l10n-out" }); console.log("NO ERROR"); }
catch (e) { console.log(e instanceof ConfigError ? "ConfigError " + e.problems.join(" | ") : "OTHER " + e); }
`,
        );
        return import("esbuild").then(async (esbuild) => {
            await esbuild.build({ absWorkingDir: ROOT, entryPoints: [path.join(dir, "entry.ts")], outfile: path.join(dir, "out.mjs"), bundle: true, platform: "node", format: "esm", target: "node24", external: EXTERNAL, plugins: [l10nFilesPlugin], logLevel: "silent", banner: { js: 'import { createRequire as __r } from "node:module"; if (typeof globalThis.require === "undefined") globalThis.require = __r(import.meta.url);' } });
            const out = execFileSync(process.execPath, ["out.mjs"], { cwd: dir, encoding: "utf8" });
            expect(out).toContain("ConfigError");
            expect(out).toContain("$.scope: required");
        });
    }, 120_000);

    it("fails the build, not the runner, when the engine stops reading its files the expected way", async () => {
        const esbuild = await import("esbuild");
        const dir = path.join(tmp, "moved", "l10n-engine", "packages", "checks", "src");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "shared.ts"), "export const x = 1;\n");
        fs.writeFileSync(path.join(dir, "entry.ts"), 'import { x } from "./shared.ts"; console.log(x);\n');
        await expect(esbuild.build({ entryPoints: [path.join(dir, "entry.ts")], write: false, bundle: true, plugins: [l10nFilesPlugin], logLevel: "silent" })).rejects.toThrow(/no longer reads finder\.js/);
    });
});
