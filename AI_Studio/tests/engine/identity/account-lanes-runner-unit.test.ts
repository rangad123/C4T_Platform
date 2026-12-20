/**
 * One lane per account on a runner, without one runner task per lane round. A batch of API tests that all sign in as the project's
 * account shares one lane (./account-lanes-unit.test.ts); a runner that reports `accountLanes` gets the whole batch as ONE task, each
 * script marked with its lane, and runs the lane's scripts one at a time inside that task (lanes.ts executeInLanes, agent/task-child.ts).
 * An older runner, which does not report it, gets one task per round as before. No browser, no runner process.
 */
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Capabilities, TaskOffer } from "../../../src/agent-protocol/schema.js";
import { CapabilityProbe } from "../../../src/agent/capabilities.js";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { ExecutionBatch, ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { executeInLanes } from "../../../src/engine/validation/lanes.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";
import { AgentService } from "../../../src/platform/runners/agent-services.js";

const HELLO = { os: "linux", arch: "x64", node: "v24.0.0", browsers: ["chromium"] };
const passed = (testId: string): ScriptRun => ({ testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [] });

describe("a batch of signed-in API tests on a runner", () => {
    const config = loadConfig({});
    const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };
    const model = { pages: [], apis: [] } as unknown as AppModel;
    const N = 6;
    const tests = Array.from({ length: N }, (_, i) =>
        TestSpecSchema.parse({ testId: `API-00${i + 1}`, title: `Cart call ${i + 1}`, kind: "api", steps: [{ action: "request", method: "POST", path: "/api/cart/items", body: { productId: `p${i}` } }] }),
    ).map((spec) => ({ spec, framework: "playwright-api" as const }));

    /** The platform's runner executor for a job whose starter's runner said `caps`; each runner task it would send is recorded instead. */
    const runnerWith = (caps: Record<string, unknown>) => {
        const svc = { jobStarter: () => ({ ownerId: "u-1", kind: "person" }), ownRunner: () => ({ agent: { capabilities: caps } }) };
        const executor = AgentService.prototype.executorFor.call(svc as unknown as AgentService, { projectId: "p1", jobId: "j1" });
        const tasks: ExecutionBatch["scripts"][] = [];
        Object.assign(executor, { executeOne: async (_adapter: string, batch: ExecutionBatch) => (tasks.push(batch.scripts), batch.scripts.map((s) => passed(s.testId))) });
        return { executor, tasks };
    };
    const validate = (executor: ScriptExecutor) =>
        validateBatch(ctx, { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true, apiToken: "t" }, render: { baseUrl: "http://127.0.0.1:1" }, model, maxRepairAttempts: 0, workers: 3, executor }, tests.map((t) => ({ ...t })), { async onAttempt() {}, async onFinal() {} });

    it("goes as one runner task to a runner that keeps lanes, every script marked with the account it signs in as", async () => {
        const { executor, tasks } = runnerWith({ ...HELLO, accountLanes: true });
        const outcomes = await validate(executor);
        expect(outcomes.map((o) => o.status)).toEqual(Array(N).fill("VALIDATED"));
        expect(tasks).toHaveLength(1);
        expect(tasks[0]!.map((s) => [s.testId, s.lane])).toEqual(tests.map((t) => [t.spec.testId, "main"]));
    });

    it("goes as one task per round to an older runner, which would not keep them apart", async () => {
        const { executor, tasks } = runnerWith(HELLO);
        await validate(executor);
        expect(tasks.map((t) => t.map((s) => s.testId))).toEqual(tests.map((t) => [t.spec.testId]));
    });

    it("a current runner reports accountLanes; an older runner's hello, without it, still parses", async () => {
        const caps = await new CapabilityProbe({ env: { ANDROID_AVD_HOME: path.join(os.tmpdir(), "avd-none"), TAQWRIGHT_HOME: path.join(os.tmpdir(), "no-taqwright") }, platform: "linux", browsers: () => ["chromium"], exec: async () => undefined }).get();
        expect(caps.accountLanes).toBe(true);
        expect(Capabilities.parse(HELLO).accountLanes).toBeUndefined();
    });
});

describe("inside the runner's one task", () => {
    type Span = { id: string; lane?: string; start: number; end: number };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

    it("scripts of one lane never run at the same time; the others run beside them; results and progress cover the whole task", async () => {
        // As the task travels: the lane survives the offer's check.
        const lanes = ["main", undefined, "main", "role:bob", "main", undefined];
        const offer = TaskOffer.parse({
            taskId: "t1", jobId: "j1", adapterId: "playwright", leaseSeconds: 60, workers: 3, env: { baseUrl: "http://127.0.0.1:1", headless: true },
            scripts: lanes.map((lane, i) => ({ testId: `API-00${i + 1}`, filename: `api-00${i + 1}.spec.ts`, content: "", ...(lane ? { lane } : {}) })),
        });
        expect(offer.scripts.map((s) => s.lane)).toEqual(lanes);

        // A fake framework that runs a call's scripts `workers` at a time, as Playwright does.
        const spans: Span[] = [];
        const progress: Array<[number, number]> = [];
        const adapter = {
            async execute(batch: ExecutionBatch, _env: unknown, opts: { workers: number; onProgress?: (p: { done: number; total: number; status: "passed"; title: string }) => void }) {
                const queue = [...batch.scripts];
                let done = 0;
                await Promise.all(Array.from({ length: Math.min(opts.workers, queue.length) }, async () => {
                    for (let s = queue.shift(); s; s = queue.shift()) {
                        const span: Span = { id: s.testId, lane: s.lane, start: performance.now(), end: Infinity };
                        spans.push(span);
                        await sleep(30);
                        span.end = performance.now();
                        opts.onProgress?.({ done: ++done, total: batch.scripts.length, status: "passed", title: s.testId });
                    }
                }));
                return batch.scripts.map((s) => passed(s.testId));
            },
        };
        const runs = await executeInLanes(adapter, { scratchDir: os.tmpdir(), scripts: offer.scripts.map(({ baselines: _b, ...s }) => s) }, { run: { baseUrl: "http://127.0.0.1:1", headless: true } }, { workers: 3, onProgress: (p) => progress.push([p.done, p.total]) });

        expect(runs.map((r) => r.testId)).toEqual(offer.scripts.map((s) => s.testId));
        const main = spans.filter((s) => s.lane === "main");
        expect(main.map((s) => s.id)).toEqual(["API-001", "API-003", "API-005"]);
        for (const a of main) for (const b of main) if (a !== b) expect(overlaps(a, b), `${a.id} and ${b.id} ran at the same time`).toBe(false);
        expect(spans.filter((s) => s.lane !== "main").some((o) => main.some((m) => overlaps(o, m)))).toBe(true);
        expect(progress.at(-1)).toEqual([6, 6]);
    });
});
