/**
 * Owner's rule: verification judges a screen review again with the model on every attempt; it never takes the verdict the response
 * cache kept for a pixel-identical screenshot. The model double here sits inside the REAL cache wrapper (llm-response-cache.ts), with a
 * meter between them as in job-runner.ts `jobLlm`, so a kept verdict would answer without reaching the model or the meter.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { EngineContext } from "../../../src/engine/context.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { applyVisionJudgement } from "../../../src/engine/vision/judge.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { harvestExecutionFindings, verifyAfterJob, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { JobResponseCache, ResponseCacheStore } from "../../../src/platform/ai/llm-response-cache.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";

let platform: Platform;
let dir = "";
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-verify-fresh-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "verify-fresh-secret-key-0123456789", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const shot = () => {
    const file = path.join(dir, `shot-${Math.random().toString(36).slice(2)}.png`);
    fs.writeFileSync(file, PNG);
    return file;
};
const passedRun = (testId: string): ScriptRun => ({
    testId,
    status: "passed",
    durationMs: 1,
    failedStepIndex: -1,
    steps: [
        { index: 0, title: "1. navigate", status: "passed" },
        { index: 1, title: "2. check", status: "passed" },
    ],
    artifacts: [],
    responses: [],
    notes: ["Attempt 1 of 1: the test never signs in"],
    vision: [{ step: 1, path: shot() }],
});

it("asks the model on every verification attempt, though the cache holds a verdict for the same picture", async () => {
    const projectId = String(platform.repo.createProject({ name: "Fresh screens" }).id);
    const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5595", { ...DEFAULT_JOB_OPTIONS }) as string;
    const suiteId = platform.repo.getOrCreateSuite(projectId, "Cart", "cart");
    const job = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [] });

    // The model double, the meter around it, and the real cache around both.
    let answer: unknown = { ok: false, confidence: "high", problems: ["The Pay button covers the total"] };
    let modelCalls = 0;
    let metered = 0;
    const model = { modelName: "scripted-vision", model: undefined as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: async () => ({}), imageObject: async () => (modelCalls++, answer) } as unknown as LlmClient;
    const meter = (c: LlmClient): LlmClient => ({ ...c, imageObject: (async (a: never) => (metered++, c.imageObject!(a))) as LlmClient["imageObject"] });
    const cache = new JobResponseCache({ store: new ResponseCacheStore(platform.db.sql), projectId, jobId: job.id, secrets: [], modelName: "scripted-vision" });
    const llm = cache.wrap(model, meter);

    // Validation (and every other non-verify caller) keeps the cache: the second look at the same picture is the kept "fail" verdict.
    const ctx = { llm, emit: () => undefined } as unknown as EngineContext;
    const seen = [passedRun("UX-201"), passedRun("UX-201")];
    for (const r of seen) await applyVisionJudgement(ctx, undefined, r);
    expect(modelCalls).toBe(1);
    expect(seen.map((r) => r.visionJudged)).toEqual(["finding", "finding"]);

    // The finding that validation made from it.
    const spec = TestSpecSchema.parse({ testId: "UX-201", title: "T UX-201", kind: "web", category: "Cart", source: { origin: "browser-agent", requirements: ["R-2"] }, expectedResults: ["The cart looks right"], steps: [{ action: "navigate", url: "/cart" }, { action: "assert", check: "looksRight", expected: "" }] });
    const id = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec, framework: "playwright", validationStatus: "NEEDS_REVIEW" });
    const t = platform.repo.getTest(id)!;
    const store = new CandidateFindingStore(platform.sql);
    const [finding] = await harvestExecutionFindings(store, { projectId, jobId: job.id, failed: [{ test: { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: seen[0]! }] });
    platform.repo.setJobStatus(job.id, "COMPLETED");

    // Now the model says the screen is fine. Verification replays the same picture 3 times: 3 model calls, all metered, and the vote
    // counts the new "pass" answers, so the finding is not reproduced.
    answer = { ok: true, confidence: "high", problems: [] };
    modelCalls = 0;
    metered = 0;
    const execute: VerifyDeps["execute"] = async (_a, b) => [1, 2, 3].map(() => passedRun(b.scripts[0]!.testId));
    await verifyAfterJob(platform, platform.repo.getJob(job.id)!, { execute, harvested: true, llm });
    expect(modelCalls).toBe(3);
    expect(metered).toBe(3);
    const f = (await store.get(projectId, finding!.id))!;
    expect(f.attempts.map((a) => (a as { outcome: string }).outcome)).toEqual(["passed", "passed", "passed"]);
    expect(f.state).not.toBe("reproduced");

    // The verification calls neither read nor replaced the kept verdict: validation still gets the "fail" it kept, without a call.
    const again = passedRun("UX-201");
    await applyVisionJudgement({ llm, emit: () => undefined } as unknown as EngineContext, undefined, again);
    expect(modelCalls).toBe(3);
    expect(again.visionJudged).toBe("finding");
});
