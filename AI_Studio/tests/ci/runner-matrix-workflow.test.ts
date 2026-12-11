/**
 * The CI workflows cannot run here, so the parts that guard safety are read and checked: the real-machine workflow
 * (.github/workflows/runner-matrix.yml) pins its actions, keeps to its own ports and holds no secret; the deploy workflow signs the runner
 * update with the key from its secret only. See docs/features/runners/real-machine-checks.md. The branded-browser lookup of scripts/ui-browsers.mjs
 * is checked below (file paths only).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
// @ts-expect-error plain JavaScript script (no type declarations)
import { brandedPaths, installedAt } from "../../scripts/ui-browsers.mjs";

const REPO = path.resolve(fileURLToPath(new URL("../", import.meta.url)), "..");
// The workflows live at the repository root, one level above the platform's folder (AI_Studio/).
const WORKFLOWS = path.join(REPO, "..", ".github", "workflows");
const FILE = path.join(WORKFLOWS, "runner-matrix.yml");
const text = fs.readFileSync(FILE, "utf8");

type Step = { name?: string; run?: string; uses?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, string>; "continue-on-error"?: boolean | string };
const runs = (steps: Step[]) => steps.filter((s) => s.run).map((s) => s.run!.trim());

describe("the real-machine workflow", () => {
    it("pins every action to a major version, uses only its own ports, and holds no secret", () => {
        const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
        expect(uses.length).toBeGreaterThan(0);
        for (const u of uses) expect(u).toMatch(/^actions\/(checkout|setup-node|upload-artifact)@v\d+$/);
        // Each smoke run uses its port and the next (the sample app), and with --explore the one after (the scripted model).
        const spans = [...text.matchAll(/smoke-runner\.mjs ([^\n]*)--port (\d+)/g)].map((m) => Array.from({ length: m[1]!.includes("--explore") ? 3 : 2 }, (_, i) => Number(m[2]) + i));
        expect(spans.length).toBe(3);
        for (const p of spans.flat()) {
            expect(p).toBeGreaterThanOrEqual(6950);
            expect(p).toBeLessThanOrEqual(6969);
        }
        expect(new Set(spans.flat()).size).toBe(spans.flat().length);
        expect(text).not.toMatch(/secrets\./);
        expect(text).not.toMatch(/GITHUB_TOKEN|pull_request_target/);
        expect(text).not.toMatch(/aitg_|aite_|x-api-key|API_KEY\s*[:=]/i);
    });
});

describe("the deploy workflow's signing steps", () => {
    const text = fs.readFileSync(path.join(WORKFLOWS, "ai-studio-deploy.yml"), "utf8");
    const dep = YAML.parse(text) as any;
    it("signs the runner update in a job that installs no package, with the key from the secret only, and says so when the key is missing", () => {
        const job = dep.jobs["sign-runner-update"];
        expect(job.needs).toBe("runner-downloads");
        const r = runs(job.steps).join("\n");
        expect(r).not.toMatch(/npm (ci|install)/);
        expect(r).toContain("node AI_Studio/scripts/sign-runner-update.mjs --kit");
        expect(r).toMatch(/RUNNER_UPDATE_SIGNING_KEY is not set/);
        const sign = (job.steps as Step[]).find((s) => s.run?.includes("sign-runner-update.mjs"))!;
        expect(sign.env?.RUNNER_UPDATE_SIGNING_KEY).toBe("${{ secrets.RUNNER_UPDATE_SIGNING_KEY }}");
        // The deploy takes the signed downloads when there are any.
        expect(dep.jobs.deploy.needs).toEqual(["runner-downloads", "sign-runner-update"]);
    });
});

describe("the browsers the platform's pages are opened in", () => {
    it("finds Chrome and Edge by their files at the usual install places, per system", () => {
        const env = { LOCALAPPDATA: "C:\\Users\\m\\AppData\\Local", PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)" };
        expect(brandedPaths("msedge", "win32", env)).toEqual(["C:\\Users\\m\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"]);
        expect(brandedPaths("chrome", "darwin", {})).toEqual(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]);
        expect(brandedPaths("msedge", "linux", {})).toEqual(["/opt/microsoft/msedge/msedge"]);
        const at = installedAt("chrome", { platform: "win32", env, exists: (p: string) => p === "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe" });
        expect(at).toBe("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe");
        expect(installedAt("msedge", { platform: "linux", env: {}, exists: () => false })).toBeUndefined();
    });
});
