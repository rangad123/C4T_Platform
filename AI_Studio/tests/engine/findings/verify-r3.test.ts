/**
 * Quality round 3 (2026-12-18), lane verify: the app's own API host and a 5xx before a missing element count as the application
 * (verify-r3-1, r3-3); a page that answered 404 after the test passed before is a regression, not the test's address (r3-4); a pass after a
 * failed attempt that wrote is not a pass (r3-6); verification is a job of its own, kept apart from the project's next run (r3-7); a fix
 * check does not mark Fixed when the test's failing check was changed (r3-9). Real platform where needed, scripted executor; no browser, no AI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { ownCheckFault } from "../../../src/engine/findings/expectation.js";
import { carriedOver, verdictOf } from "../../../src/engine/findings/reproduce.js";
import type { Attempt } from "../../../src/engine/findings/view.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { testStepFault } from "../../../src/engine/validation/test-fault.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { attemptOf } from "../../../src/platform/findings/adapters.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { checkFix } from "../../../src/platform/findings/regression-service.js";
import { harvestExecutionFindings, verifyAfterJob, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";

const NOT_FOUND = "TimeoutError: locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Add to cart' })";
const addToCart = TestSpecSchema.parse({
    testId: "WEB-010",
    title: "Add a product to the cart",
    kind: "web",
    category: "Cart",
    source: { origin: "browser-agent", requirements: ["R-1"] },
    expectedResults: ["The product is in the cart"],
    steps: [{ action: "navigate", url: "/products/1" }, { action: "click", locator: { by: "role", role: "button", name: "Add to cart" } }],
});
const clickFailed: ScriptRun = {
    testId: "WEB-010",
    status: "failed",
    durationMs: 1,
    failedStepIndex: 1,
    steps: [
        { index: 0, title: "1. navigate", status: "passed" },
        { index: 1, title: "2. click", status: "failed", error: NOT_FOUND },
    ],
    artifacts: [],
    responses: [],
};
const evidenceOf = (requests: Array<{ step: number; type: string; method?: string; path: string; status: number; host?: string }>) => ({
    requests: requests.map((r) => ({ t: 0, method: "GET", ...r })),
});

describe("the application's own API host and its 5xx (verify-r3-1, r3-3)", () => {
    it("a request to the project's API host is the application's own; a third party's is not", () => {
        const ev = evidenceOf([
            { step: 2, type: "fetch", method: "POST", path: "/api/cart", status: 500, host: "api.shop.test" },
            { step: 2, type: "fetch", path: "/collect", status: 503, host: "www.google-analytics.com" },
        ]);
        const a = attemptOf(clickFailed, addToCart, ev, "api.shop.test");
        expect(a.requests).toEqual([
            { method: "POST", path: "/api/cart", status: 500, own: true },
            { method: "GET", path: "/collect", status: 503, own: false },
        ]);
    });

    it("a button that never came because the page answered 500 is not the test's step", () => {
        expect(testStepFault(clickFailed, addToCart.steps[1], [{ own: true, status: 500 }])).toBeUndefined();
        // A third party's 5xx, or none, leaves it the test's.
        expect(testStepFault(clickFailed, addToCart.steps[1], [{ own: false, status: 503 }])).toMatch(/The test needs fixing/);
        expect(testStepFault(clickFailed, addToCart.steps[1])).toMatch(/The test needs fixing/);
        // The 500 on the step before the click (the page load) is the step's evidence.
        const a = attemptOf(clickFailed, addToCart, evidenceOf([{ step: 1, type: "document", path: "/products/1", status: 500 }]));
        expect(a.stepFault).toBeUndefined();
        expect(a.requests).toEqual([{ method: "GET", path: "/products/1", status: 500, own: true }]);
    });
});

describe("a page that answered 404 after the test passed before (verify-r3-4)", () => {
    const spec = TestSpecSchema.parse({
        testId: "WEB-011",
        title: "Product price",
        kind: "web",
        category: "Shop",
        source: { origin: "browser-agent" },
        expectedResults: ["The price is $21.00"],
        steps: [{ action: "navigate", url: "/products/1" }, { action: "assert", check: "exactText", locator: { by: "testId", value: "price" }, expected: "$21.00" }],
    });
    const gone = { outcome: "failed", failedStep: 2, requests: [{ method: "GET", path: "/products/1", status: 404, own: true }] };
    it("is the application's regression, not an address the test guessed", () => {
        expect(ownCheckFault(spec, [gone, gone, gone], { validated: true })).toBeUndefined();
        expect(ownCheckFault(spec, [gone, gone, gone])).toMatch(/answered 404 in every failed attempt/);
    });
});

describe("a pass after a failed attempt that wrote (verify-r3-6)", () => {
    it("does not count as a pass: the finding goes to a person, not Flaky", () => {
        const firstSave: Attempt = {
            outcome: "failed",
            failedStep: 3,
            check: "exactText",
            value: "Saved",
            error: "Error: expect(locator).toHaveText(expected) failed",
            requests: [{ method: "POST", path: "/api/profile", status: 201, own: true }],
            stack: [],
        };
        const pass: Attempt = { outcome: "passed", requests: [], stack: [] };
        const v = verdictOf({ expected: { text: "Saved", source: "R-1", stated: "explicit" } }, carriedOver([firstSave, pass, pass]), { clean: false, note: "on the shared test account" });
        expect(v.to).toBe("needs_manual_review");
        expect(v.reason).toMatch(/reset request/);
    });
});

let platform: Platform;
let dir = "";
let store: CandidateFindingStore;
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-verify-r3-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "verify-r3-secret-key-0123456789abcdef", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    store = new CandidateFindingStore(platform.sql);
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const ERROR = 'Error: expect(locator).toHaveText(expected) failed\n\nExpected string: "$21.00"\nReceived string: "$16.75"';
const cart = (expected: string) =>
    TestSpecSchema.parse({
        testId: "WEB-001",
        title: "Cart total",
        kind: "web",
        category: "Cart",
        source: { origin: "browser-agent", requirements: ["R-2"] },
        expectedResults: ["The total is $21.00 (rule R-2)"],
        steps: [{ action: "navigate", url: "/cart" }, { action: "assert", check: "exactText", locator: { by: "testId", value: "total" }, expected, source: "R-2" }],
    });
const run = (outcome: "pass" | "fail"): ScriptRun => ({
    testId: "WEB-001",
    status: outcome === "pass" ? "passed" : "failed",
    durationMs: 1,
    failedStepIndex: outcome === "pass" ? -1 : 1,
    steps: [
        { index: 0, title: "1. navigate", status: "passed" },
        { index: 1, title: "2. check", status: outcome === "pass" ? "passed" : "failed", ...(outcome === "fail" ? { error: ERROR } : {}) },
    ],
    artifacts: [],
    responses: [],
    notes: ["Attempt 1 of 3: the test never signs in"],
});

async function project(name: string, expected = "$21.00") {
    const projectId = String(platform.repo.createProject({ name }).id);
    const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5597", { ...DEFAULT_JOB_OPTIONS }) as string;
    const suiteId = platform.repo.getOrCreateSuite(projectId, "Cart", "cart");
    const testId = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec: cart(expected), framework: "playwright", validationStatus: "VALIDATED" });
    return { projectId, appId, testId };
}

describe("verification is a job of its own (verify-r3-7)", () => {
    it("a finished run's findings get a verification job, which never runs beside the project's next run", async () => {
        const s = await project("Local shop");
        const runA = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.testId] });
        platform.repo.addExecution({ testId: s.testId, scriptId: null, jobId: runA.id, attempt: 1, status: "failed", durationMs: 1, error: ERROR, startedAt: new Date().toISOString(), steps: run("fail").steps });
        platform.repo.setJobStatus(runA.id, "COMPLETED");

        const r = await verifyAfterJob(platform, platform.repo.getJob(runA.id)!);
        expect(r?.queuedJobId, JSON.stringify(r)).toBeTruthy();
        expect(platform.repo.getJob(r!.queuedJobId!)?.options).toMatchObject({ mode: "verify", verifyJobId: runA.id });
        expect((await store.list(s.projectId)).map((f) => f.state)).toEqual(["candidate"]);

        const runB = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.testId] });
        // The two never run at once (repo.ts claimNextJob): a queued verification waits behind the queued run, then the run behind it.
        expect(platform.repo.claimNextJob(60_000, "worker-1")?.id).toBe(runB.id);
        expect(platform.repo.claimNextJob(60_000, "worker-2")).toBeUndefined();
        expect(platform.repo.getJob(r!.queuedJobId!)?.status).toBe("QUEUED");
    });
});

describe("a fix check whose test no longer has the failing check (verify-r3-9)", () => {
    it("is not checked: the finding keeps its state and its history says why", async () => {
        // The finding failed step 2 expecting $21.00; the test now expects $16.75, the value the bug shows.
        const s = await project("Edited test shop", "$16.75");
        const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.testId] });
        const t = platform.repo.getTest(s.testId)!;
        const [f] = await harvestExecutionFindings(store, { projectId: s.projectId, jobId: job.id, failed: [{ test: { id: t.id, title: t.title, spec: cart("$21.00"), meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: run("fail") }] });
        platform.repo.setJobStatus(job.id, "COMPLETED");
        const failed = attemptOf(run("fail"), cart("$21.00"));
        expect(failed).toMatchObject({ failedStep: 2, check: "exactText", value: "$21.00" });
        await store.transition(s.projectId, f!.id, { to: "verification_pending", by: "engine" });
        await store.transition(s.projectId, f!.id, { to: "reproduced", by: "engine", set: { attempts: [failed, failed, failed], confidence: { confidence: "high", factors: [] } as never } });
        await store.transition(s.projectId, f!.id, { to: "confirmed", by: "engine" });

        const check = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "verify", testIds: [s.testId], fixCheck: { findingIds: [f!.id], by: "person", source: "a person" } });
        let calls = 0;
        const execute: VerifyDeps["execute"] = async () => (calls++, [run("pass"), run("pass"), run("pass")]);
        const done = await checkFix(platform, check, { execute });
        expect(done).toMatchObject([{ id: f!.id, fixed: false, reason: expect.stringMatching(/no longer has the check the bug failed \(step 2, “\$21\.00”\)/) }]);
        expect(calls).toBe(0);
        expect((await store.get(s.projectId, f!.id))!.state).toBe("confirmed");
        expect((await store.history(s.projectId, f!.id)).at(-1)!.reason).toMatch(/^Fix claimed — not checked: the test no longer has the check/);
    });
});
