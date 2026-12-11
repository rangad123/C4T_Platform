/**
 * Deliberate-fault runs record no trace (mutation/faults.ts): only their pass or fail is read, so the trace Playwright records for every
 * run (and keeps for a failing one, which a caught fault is) is work thrown away. The option goes scoreTests (`trace: false`) -> the
 * executor's options -> the Playwright adapter -> runScripts -> the run's Playwright config. Every other run keeps its failure trace.
 * No browser, no AI: the executor and runScripts are stand-ins where a run would start.
 */
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ExecutionOptions, ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";

const seen = vi.hoisted(() => ({ runScripts: [] as Array<{ trace?: false }> }));
vi.mock("../../../src/engine/validation/runner.js", async (orig) => ({
    ...(await orig<object>()),
    runScripts: async (_dir: string, _scripts: unknown[], _env: unknown, opts: { trace?: false }) => (seen.runScripts.push(opts), []),
}));

const { runConfigOf } = await vi.importActual<typeof import("../../../src/engine/validation/runner.js")>("../../../src/engine/validation/runner.js");
const { playwrightAdapter } = await import("../../../src/engine/frameworks/index.js");
const { scoreTests } = await import("../../../src/engine/mutation/faults.js");
const { validateBatch } = await import("../../../src/engine/validation/validator.js");

const KEPT = 'trace: { mode: "retain-on-failure-and-retries"';

describe("deliberate-fault runs record no trace", () => {
    it("the run config: trace off when asked, the failure trace kept otherwise (variants and a runner's browser included)", () => {
        expect(runConfigOf([], {})).toContain(KEPT);
        const off = runConfigOf([], { trace: false });
        expect(off).toContain('trace: "off"');
        expect(off).not.toContain(KEPT);
        expect(runConfigOf([{ name: "phone", device: "Pixel 7" }], { trace: false, browser: { channel: "chrome" } })).toContain('trace: "off"');
        expect(runConfigOf([{ name: "phone", device: "Pixel 7" }], {})).toContain(KEPT);
    });

    it("the Playwright adapter hands it to runScripts", async () => {
        seen.runScripts.length = 0;
        const batch = { scratchDir: "/nonexistent", scripts: [] };
        await playwrightAdapter.execute(batch, { run: { baseUrl: "http://127.0.0.1:1", headless: true } }, { workers: 1, trace: false });
        await playwrightAdapter.execute(batch, { run: { baseUrl: "http://127.0.0.1:1", headless: true } }, { workers: 1 });
        expect(seen.runScripts.map((o) => o.trace)).toEqual([false, undefined]);
    });

    it("scoreTests asks the executor for no trace on every fault run; a validation run still asks for nothing", async () => {
        const config = loadConfig({});
        const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };
        const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Total", kind: "web", steps: [{ action: "navigate", url: "/cart" }, { action: "assert", check: "text", locator: { by: "css", value: "#total" }, expected: "Total: $25.00" }] as Step[] });
        const calls: ExecutionOptions[] = [];
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_a, batch, _e, opts) {
                calls.push(opts);
                return batch.scripts.map((s): ScriptRun => ({ testId: s.testId, status: "failed", durationMs: 1, failedStepIndex: 1, steps: [{ index: 1, status: "failed" }] as never, artifacts: [], responses: [] }));
            },
        };
        const env = { baseUrl: "http://127.0.0.1:1", headless: true };
        const scores = await scoreTests(ctx, { scratchDir: config.scratchDir, env, render: { baseUrl: env.baseUrl }, workers: 1, executor }, [spec]);
        // The fault runs ran and were judged as before: every fault caught.
        expect(scores.get("WEB-001")).toMatchObject({ caught: 4, total: 4 });
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((o) => o.trace === false)).toBe(true);
        calls.length = 0;
        await validateBatch(ctx, { scratchDir: config.scratchDir, env, render: { baseUrl: env.baseUrl }, model: { pages: [], apis: [] } as unknown as AppModel, maxRepairAttempts: 0, workers: 1, executor }, [{ spec, framework: "playwright" as const }], { async onAttempt() {}, async onFinal() {} });
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.some((o) => "trace" in o)).toBe(false);
    });
});
