/**
 * Verification by finding type (P#1, P1-#2, P1-#12): rule facts and timing results are not replayed; a screen review's replay is judged
 * by the model again; a visual check's replay gets its baseline; findings are grouped even when nothing verifies them; one AI
 * explanation per duplicate group. Scripted model and executor only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { AttemptSchema } from "../../../src/engine/findings/view.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { fromCandidate } from "../../../src/platform/findings/adapters.js";
import { classOf, groupAfterJob, harvestExecutionFindings, verifyAfterJob, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";

let platform: Platform;
let dir = "";
let store: CandidateFindingStore;
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-verify-kind-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "verify-kind-secret-key-0123456789", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    store = new CandidateFindingStore(platform.sql);
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const total = { action: "assert", check: "exactText", locator: { by: "testId", value: "total" }, expected: "$21.00", source: "R-2" };
const spec = (testId: string, check: Record<string, unknown> = total) =>
    TestSpecSchema.parse({ testId, title: `T ${testId}`, kind: "web", category: "Cart", source: { origin: "browser-agent", requirements: ["R-2"] }, expectedResults: ["The total is $21.00 (rule R-2)"], steps: [{ action: "navigate", url: "/cart" }, check] });
const run = (testId: string, error: string | undefined, extra: Partial<ScriptRun> = {}): ScriptRun => ({
    testId,
    status: error ? "failed" : "passed",
    durationMs: 1,
    failedStepIndex: error ? 1 : -1,
    steps: [
        { index: 0, title: "1. navigate", status: "passed" },
        { index: 1, title: "2. check", status: error ? "failed" : "passed", ...(error ? { error } : {}) },
    ],
    artifacts: [],
    responses: [],
    notes: ["Attempt 1 of 1: the test never signs in"],
    ...extra,
});
const WRONG_TOTAL = 'Error: expect(locator).toHaveText(expected) failed. Expected "$21.00", received "$16.75"';

/** A project with one finding per test (each test's failure as given), its job finished. */
async function project(name: string, tests: Array<{ key: string; check?: Record<string, unknown>; error: string; meta?: Record<string, unknown> }>) {
    const projectId = String(platform.repo.createProject({ name }).id);
    const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5594", { ...DEFAULT_JOB_OPTIONS }) as string;
    const suiteId = platform.repo.getOrCreateSuite(projectId, "Cart", "cart");
    const job = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [] });
    const failed = tests.map((x) => {
        const id = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec: spec(x.key, x.check), framework: "playwright", validationStatus: "NEEDS_REVIEW", ...(x.meta ? { meta: x.meta } : {}) });
        const t = platform.repo.getTest(id)!;
        return { test: { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: run(t.testKey, x.error) };
    });
    const findings = await harvestExecutionFindings(store, { projectId, jobId: job.id, failed });
    platform.repo.setJobStatus(job.id, "COMPLETED");
    return { projectId, job: platform.repo.getJob(job.id)!, findings, tests: failed.map((f) => f.test) };
}

describe("findings that are facts or measurements", () => {
    it("are not replayed; an ordinary finding and an access check still are", async () => {
        const s = await project("Facts", [
            { key: "AXE-101", error: 'Error: Accessibility audit failed: 1 WCAG rule violated at "serious" impact or above\n- color-contrast [serious]: low contrast' },
            { key: "SEC-101", error: "Error: Security check failed: securityHeaders\n- [medium] Content-Security-Policy is missing", meta: { security: true } },
            { key: "PERF-101", error: "Error: Page speed check failed: LCP 5200 ms over 2500 ms" },
            { key: "ACC-101", error: "Error: Security check failed: a visitor opened /admin", meta: { access: true } },
            { key: "WEB-101", error: WRONG_TOTAL },
        ]);
        const ran: string[] = [];
        const execute: VerifyDeps["execute"] = async (_a, b) => (ran.push(b.scripts[0]!.testId), [1, 2, 3].map(() => run(b.scripts[0]!.testId, WRONG_TOTAL)));
        await verifyAfterJob(platform, s.job, { execute, harvested: true });
        expect(ran.sort()).toEqual(["ACC-101", "WEB-101"]);
        const states = await Promise.all(s.findings.slice(0, 3).map(async (f) => (await store.get(s.projectId, f.id))!.state));
        expect(states).toEqual(["candidate", "candidate", "candidate"]);
    });
});

describe("a screen review's replay", () => {
    const looks = { action: "assert", check: "looksRight", expected: "" };
    const shot = () => {
        const file = path.join(dir, `shot-${Math.random().toString(36).slice(2)}.png`);
        fs.writeFileSync(file, PNG);
        return file;
    };
    const vision = (looked: unknown[]): LlmClient =>
        ({ modelName: "scripted-vision", model: undefined as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: async () => ({}), imageObject: async () => (looked.push(1), { ok: false, confidence: "high", problems: ["The Pay button covers the total"] }) }) as unknown as LlmClient;
    const execute: VerifyDeps["execute"] = async (_a, b) => [1, 2, 3].map(() => run(b.scripts[0]!.testId, undefined, { vision: [{ step: 1, path: shot() }] }));

    it("asks the model again about each attempt's screenshot, so a screen that still looks wrong is not 'did not come back'", async () => {
        const s = await project("Screens", [{ key: "UX-101", check: looks, error: "Error: AI judgement — please look: the screen may not look right (high confidence)" }]);
        const looked: unknown[] = [];
        const r = await verifyAfterJob(platform, s.job, { execute, harvested: true, llm: vision(looked) });
        expect(looked).toHaveLength(3);
        const f = (await store.get(s.projectId, s.findings[0]!.id))!;
        expect(f.state).not.toBe("unconfirmed");
        expect(f.attempts.map((a) => (a as { outcome: string }).outcome)).toEqual(["failed", "failed", "failed"]);
        expect(r?.verified[0]?.reason).not.toMatch(/did not come back/);
    });

    it("goes to a person when no model can judge it again", async () => {
        const s = await project("Screens, no model", [{ key: "UX-102", check: looks, error: "Error: AI judgement — please look: the screen may not look right (high confidence)" }]);
        await verifyAfterJob(platform, s.job, { execute, harvested: true });
        const f = (await store.get(s.projectId, s.findings[0]!.id))!;
        expect(f.state).toBe("needs_manual_review");
        expect((await store.history(s.projectId, f.id)).at(-1)?.reason).toMatch(/screen review could not be done again: no AI model/);
    });
});

describe("a visual check's replay", () => {
    it("is sent the test's approved baseline", async () => {
        const shotCheck = { action: "assert", check: "screenshot", expected: 100 };
        const s = await project("Visual", [{ key: "VIS-101", check: shotCheck, error: "Error: expect(page).toHaveScreenshot(expected) failed\n  250 pixels (ratio 0.01 of all image pixels) are different." }]);
        const rel = path.posix.join(s.projectId, "_baselines", "VIS-101", "cart.png");
        const saved = await platform.store.put(rel, PNG);
        platform.repo.addArtifact({ projectId: s.projectId, testId: s.tests[0]!.id, kind: "baseline", path: rel, size: saved.size });
        const sent: unknown[] = [];
        const execute: VerifyDeps["execute"] = async (_a, b) => (sent.push(b.scripts[0]!.baselines), [1, 2, 3].map(() => run(b.scripts[0]!.testId, "Error: 250 pixels are different")));
        await verifyAfterJob(platform, s.job, { execute, harvested: true });
        expect(sent).toEqual([[{ name: "cart.png", path: expect.stringContaining("cart.png") }]]);
    });
});

describe("duplicates", () => {
    it("are grouped although nothing verifies them (VERIFY_FINDINGS off)", async () => {
        const s = await project("Group only", [
            { key: "WEB-111", error: WRONG_TOTAL },
            { key: "WEB-112", error: WRONG_TOTAL },
        ]);
        // Earlier replays left both with the same failing check (the signals grouping reads); neither is verified again now.
        const attempt = AttemptSchema.parse({ outcome: "failed", failedStep: 2, check: "exactText", target: "testId=total", value: "$21.00", error: WRONG_TOTAL });
        for (const f of s.findings) {
            await store.transition(s.projectId, f.id, { to: "verification_pending", by: "engine" });
            await store.transition(s.projectId, f.id, { to: "unconfirmed", by: "engine", reason: "Earlier attempts.", set: { attempts: [attempt, attempt] } as never });
        }
        await groupAfterJob(platform, s.job);
        const [a, b] = await Promise.all(s.findings.map(async (f) => (await store.get(s.projectId, f.id))!.groupId));
        expect(a).toBeTruthy();
        expect(a).toBe(b);
    });

    it("of one group get one AI explanation, not one each", async () => {
        const s = await project("Explain once", [{ key: "WEB-121", error: WRONG_TOTAL }]);
        const f = s.findings[0]!;
        const view = fromCandidate(f, s.tests[0]);
        const calls: string[] = [];
        const llm = { modelName: "scripted", model: undefined as never, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "", object: async (a: { purpose?: string }) => (calls.push(String(a.purpose)), { explanation: "The total misses the discount.", next: "Look at GET /api/cart." }) } as unknown as LlmClient;
        const open = { class: "open" as const, candidates: ["app_defect", "flaky"] as never, reason: "open", reproduced: { same: 1, of: 3 } };
        const account = { clean: true, note: "the test never signs in" };
        const group = { key: "fg_1", explained: new Map() };
        const first = await classOf(llm, view, [], account, open, group);
        const second = await classOf(llm, view, [], account, open, group);
        expect(calls).toEqual(["review"]);
        expect(first.shared).toBe(false);
        expect(second.shared).toBe(true);
        expect(second.ex?.explanation).toBe("The total misses the discount.");
    });
});
