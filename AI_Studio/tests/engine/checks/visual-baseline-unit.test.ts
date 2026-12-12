import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";
import { baselinesFor, isMissingBaseline, machineName, machineType } from "../../../src/engine/visual/baseline.js";

const run = (r: Partial<ScriptRun>): ScriptRun => ({ testId: "WEB-001", status: "failed", steps: [], ...r }) as ScriptRun;
const fresh = [{ name: "WEB-001-step-2.png", path: "/b/WEB-001-step-2.png" }];

describe("baselines are kept per machine type (operating system and browser)", () => {
    const f = (name: string) => ({ name, path: `/store/${name}` });

    it("a run on Linux with only a Windows baseline has no baseline, so it captures its own instead of reporting a change", () => {
        expect(baselinesFor([f("WEB-001-2.win32-chrome.png")], "linux-chromium")).toEqual([]);
    });

    it("a run compares with its own machine type's baseline, under the name its script uses", () => {
        const stored = [f("WEB-001-2.win32-chrome.png"), f("WEB-001-2.linux-chromium.png"), f("WEB-001-2.linux-chrome.png")];
        expect(baselinesFor(stored, "linux-chromium")).toEqual([{ name: "WEB-001-2.png", path: "/store/WEB-001-2.linux-chromium.png" }]);
        expect(baselinesFor(stored, "win32-chrome")).toEqual([{ name: "WEB-001-2.png", path: "/store/WEB-001-2.win32-chrome.png" }]);
    });

    it("a baseline from before machine types serves any machine type without its own; its own wins", () => {
        expect(baselinesFor([f("WEB-001-2.png")], "darwin-msedge")).toEqual([f("WEB-001-2.png")]);
        expect(baselinesFor([f("WEB-001-2.png"), f("WEB-001-2.darwin-msedge.png")], "darwin-msedge")).toEqual([{ name: "WEB-001-2.png", path: "/store/WEB-001-2.darwin-msedge.png" }]);
        expect(baselinesFor([f("WEB-001-2.darwin-msedge.png"), f("WEB-001-2.png")], "darwin-msedge")).toEqual([{ name: "WEB-001-2.png", path: "/store/WEB-001-2.darwin-msedge.png" }]);
    });

    it("test files an upload step uses travel unchanged, whatever their name", () => {
        expect(baselinesFor([f("upload--photo.win32-chrome.png"), f("upload--cv.pdf")], "linux-chromium")).toEqual([f("upload--photo.win32-chrome.png"), f("upload--cv.pdf")]);
    });

    it("a new baseline and a new screenshot are named for the machine type that took them", () => {
        expect(machineName("WEB-001-2.png", "win32-msedge")).toBe("WEB-001-2.win32-msedge.png");
        expect(machineName("WEB-001-2-actual.png", "win32-msedge")).toBe("WEB-001-2.win32-msedge-actual.png");
        // Accepting a new screenshot (POST /api/tests/:id/baseline) drops "-actual": the result is the stored name of that machine's baseline.
        expect(machineName("WEB-001-2-actual.png", "win32-msedge").replace(/-actual\.png$/, ".png")).toBe(machineName("WEB-001-2.png", "win32-msedge"));
        expect(machineType({ channel: "msedge" })).toBe(`${process.platform}-msedge`);
        expect(machineType()).toBe(`${process.platform}-chromium`);
    });
});

describe("a first visual run", () => {
    it("counts as new baselines whether Playwright failed the run (older versions) or passed it (newer ones)", () => {
        expect(isMissingBaseline(run({ status: "failed", error: "A snapshot doesn't exist at /b/WEB-001-step-2.png, writing actual.", newBaselines: fresh }))).toBe(true);
        expect(isMissingBaseline(run({ status: "passed", newBaselines: fresh }))).toBe(true);
    });

    it("does not count when nothing was written, or the run failed for another reason", () => {
        expect(isMissingBaseline(run({ status: "passed", newBaselines: [] }))).toBe(false);
        expect(isMissingBaseline(run({ status: "passed" }))).toBe(false);
        expect(isMissingBaseline(run({ status: "failed", error: "Timed out waiting for the page", newBaselines: fresh }))).toBe(false);
    });
});

describe("the stability re-run of a first visual run decides whether the baseline is kept", () => {
    const config = loadConfig({});
    const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };
    const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Home looks unchanged", kind: "web", type: "visual", steps: [{ action: "navigate", url: "/" }, { action: "assert", check: "screenshot", expected: 100 }] });
    /** Run 1 captures the baseline; run 2 compares against it: the same picture, or 48210 pixels apart (a rotating carousel). */
    const executor = (stable: boolean): ScriptExecutor => {
        let n = 0;
        return {
            name: "fake",
            async execute(_adapter, batch) {
                return batch.scripts.map((s) => {
                    n++;
                    if (n === 1) return run({ testId: s.testId, status: "passed", failedStepIndex: -1, artifacts: [], responses: [], newBaselines: fresh });
                    if (stable) return run({ testId: s.testId, status: "passed", failedStepIndex: -1, artifacts: [], responses: [] });
                    const error = "Screenshot comparison failed: 48210 pixels (ratio 0.06 of all image pixels) are different.";
                    return run({ testId: s.testId, status: "failed", failedStepIndex: 1, error, artifacts: [], responses: [], steps: [{ index: 0, title: "Open /", status: "passed" }, { index: 1, title: "Page looks the same", status: "failed", error }] });
                });
            },
        };
    };
    const validate = async (stable: boolean) => {
        const kept: Array<Array<{ name: string; path: string }>> = [];
        const [outcome] = await validateBatch(
            ctx,
            { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, model: { pages: [], apis: [] } as unknown as AppModel, maxRepairAttempts: 0, workers: 1, executor: executor(stable) },
            [{ spec, framework: "playwright" }],
            { async onAttempt() {}, async onFinal() {}, async onNewBaselines(_t, files) { kept.push(files); } },
        );
        return { outcome: outcome!, kept };
    };

    it("a page that differs between two loads is not baselined, so the next run does not compare against an unapproved picture", async () => {
        const { outcome, kept } = await validate(false);
        expect(outcome.status).toBe("FAILED_VALIDATION");
        expect(outcome.reason).toMatch(/^Page is not visually stable between two consecutive loads/);
        expect(kept).toEqual([]);
    });

    it("a stable page keeps its new baseline", async () => {
        const { outcome, kept } = await validate(true);
        expect(outcome.status).toBe("VALIDATED");
        expect(kept).toEqual([fresh]);
    });
});
