/**
 * Speed tests, without a browser or AI:
 *   - validateBatch runs every timing test (page speed, API latency, load) alone: no other test runs at the same time, the rest stay
 *     parallel, results keep their order (through a fake executor that records when each script ran);
 *   - a run against a named environment does the same: timing tests last, in a call of their own with one worker;
 *   - timing tests are not repeated on other browsers or screen sizes (variant re-runs);
 *   - a page-speed finding's advice covers the metrics that went over budget, not every metric.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { PERFORMANCE_ADVICE, PERFORMANCE_FAILURE_PREFIX } from "../../../src/engine/performance/checks.js";
import { performanceFinding } from "../../../src/engine/performance/specs.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";
import { variantEligibility } from "../../../src/engine/validation/variants.js";
import { runEnvironmentJob } from "../../../src/engine/environments/run.js";

type Span = { id: string; start: number; end: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

const web = (n: number, steps: Step[]) => TestSpecSchema.parse({ testId: `WEB-00${n}`, title: `Test ${n}`, kind: "web", steps: [{ action: "navigate", url: "/" }, ...steps] });
const speed: Step[] = [{ action: "assert", check: "pageSpeed" } as Step];
const latency = TestSpecSchema.parse({ testId: "API-001", title: "Latency", kind: "api", steps: [{ action: "request", method: "GET", path: "/api/items" }, { action: "assertResponse", check: "latency" }] });

describe("validateBatch: timing tests run alone", () => {
    const config = loadConfig({});
    const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };
    const specs = [web(1, []), web(2, speed), web(3, []), latency, web(4, []), web(5, speed)];
    const timing = new Set(["WEB-002", "API-001", "WEB-005"]);

    it("no other test runs beside a page speed or latency test; the others still run side by side; results keep their order", async () => {
        const spans: Span[] = [];
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_adapter, batch, _env, opts) {
                const queue = [...batch.scripts];
                const out: ScriptRun[] = [];
                await Promise.all(
                    Array.from({ length: Math.min(opts.workers, queue.length) }, async () => {
                        for (let s = queue.shift(); s; s = queue.shift()) {
                            const span: Span = { id: s.testId, start: performance.now(), end: Infinity };
                            spans.push(span);
                            await sleep(30);
                            span.end = performance.now();
                            out.push({ testId: s.testId, status: "passed", durationMs: 30, failedStepIndex: -1, steps: [], artifacts: [], responses: [] });
                        }
                    }),
                );
                return batch.scripts.map((s) => out.find((r) => r.testId === s.testId)!);
            },
        };
        const outcomes = await validateBatch(
            ctx,
            { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, model: { pages: [], apis: [] } as unknown as AppModel, maxRepairAttempts: 0, workers: 3, executor },
            specs.map((spec) => ({ spec, framework: spec.kind === "api" ? ("playwright-api" as const) : ("playwright" as const) })),
            { async onAttempt() {}, async onFinal() {} },
        );
        expect(outcomes.map((o) => o.spec.testId)).toEqual(specs.map((s) => s.testId));
        expect(outcomes.every((o) => o.status === "VALIDATED")).toBe(true);
        expect(spans).toHaveLength(6);
        for (const t of spans.filter((s) => timing.has(s.id))) for (const o of spans) if (o !== t) expect(overlaps(t, o), `${t.id} ran beside ${o.id}`).toBe(false);
        const rest = spans.filter((s) => !timing.has(s.id));
        expect(rest.some((a) => rest.some((b) => a !== b && overlaps(a, b)))).toBe(true);
    });
});

describe("performanceFinding: advice for the metrics over budget", () => {
    const spec = web(9, speed);
    const failed = (lines: string[]): ScriptRun => ({
        testId: spec.testId,
        status: "failed",
        durationMs: 1,
        failedStepIndex: 1,
        steps: [{ index: 1, title: "pageSpeed", status: "failed", error: `${PERFORMANCE_FAILURE_PREFIX} ${lines.length} measurements are over budget on this page (median of 3 fresh loads)\n${lines.join("\n")}` }],
        artifacts: [],
        responses: [],
    } as ScriptRun);

    it("a slow server gets server advice only; layout shifts and heavy pages get theirs", () => {
        const slow = performanceFinding(spec, failed(["- [medium] The server takes 2.0 s to start responding (aim for under 800 ms)"]))!;
        expect(slow).toContain(`How to fix: ${PERFORMANCE_ADVICE.ttfb}`);
        expect(slow).not.toContain(PERFORMANCE_ADVICE.cls);
        expect(slow).not.toContain(PERFORMANCE_ADVICE.lcp);

        const two = performanceFinding(spec, failed(["- [low] The layout shifts while loading, by 0.2 (aim for under 0.1)", "- [low] The page downloads 4.0 MB (budget 2.9 MB)"]))!;
        expect(two).toContain(PERFORMANCE_ADVICE.cls);
        expect(two).toContain(PERFORMANCE_ADVICE.weight);
        expect(two).not.toContain(PERFORMANCE_ADVICE.ttfb);
    });
});

describe("an environment run: timing tests alone", () => {
    it("runs the other tests together first, then the timing tests in their own call with one worker", async () => {
        const calls: Array<{ ids: string[]; workers: number }> = [];
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_adapter, batch, _env, opts) {
                calls.push({ ids: batch.scripts.map((s) => s.testId), workers: opts.workers });
                return batch.scripts.map((s) => ({ testId: s.testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] }));
            },
        };
        const sink = { phase: async () => undefined, counters: async () => undefined, recordEnvironment: async () => undefined };
        const ctx = { emit: () => undefined, config: { scratchDir: loadConfig({}).scratchDir, HEADLESS: true, CONCURRENCY: 3 } };
        const tests = [web(1, []), web(2, speed), web(3, [])].map((spec, i) => ({ handle: { id: `t${i}`, testId: spec.testId }, spec }));
        const summary = await runEnvironmentJob(ctx as never, { target: { name: "staging", production: false, baseUrl: "http://127.0.0.1:1/", vars: {} }, render: { baseUrl: "http://127.0.0.1:1" }, executor }, tests as never, sink as never);
        expect(calls).toEqual([{ ids: ["WEB-001", "WEB-003"], workers: 3 }, { ids: ["WEB-002"], workers: 1 }]);
        expect(summary.testsValidated).toBe(3);
    });
});

describe("variant re-runs leave timing tests out", () => {
    it("a page speed test is measured once, in the main run", () => {
        expect(variantEligibility(web(1, speed), "VALIDATED")).toEqual({ eligible: false, reason: "Speed checks are measured once, in the main run." });
        expect(variantEligibility(web(2, []), "VALIDATED")).toEqual({ eligible: true });
    });
});
