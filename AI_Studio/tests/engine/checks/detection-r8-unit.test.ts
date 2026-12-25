/**
 * Round 8 detection lane: the judge that decides whether a reproduced failure is the application's or the test's, and what "Check the
 * fix" says. Expected values come from the intended behaviour. No browser, no AI; the fix check boots a real platform with a scripted
 * executor.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { judgePageCheck, ownCheckFault } from "../../../src/engine/findings/expectation.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { checkFix, claimFix, STILL_REPRODUCES } from "../../../src/platform/findings/regression-service.js";
import { harvestExecutionFindings, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import type { Page } from "@playwright/test";
import { loadHealthRuntime } from "../../../src/engine/health/checks.js";
import type { BenchAppResult } from "../../../src/eval/bench/schema.js";
import { verifyScore, type VerifiedFinding } from "../../../src/eval/bench/verify-score.js";

const web = (steps: unknown[], title = "Cart badge counts the added item") =>
    TestSpecSchema.parse({ testId: "WEB-001", title, kind: "web", category: "Cart", type: "workflow", priority: "high", steps, expectedResults: ["The cart shows 1 item"], source: { origin: "browser-agent", requirements: [] } });

describe("detection-1: a link named by its aria-label, whose text is the count, is not a check no page can pass", () => {
    // <a href="/cart" aria-label="Cart"><svg/><span class="badge">0</span></a>: the link's name is "Cart", its text the count.
    const spec = web([
        { action: "navigate", url: "/products/1" },
        { action: "click", locator: { by: "role", role: "button", value: "Add to cart" } },
        { action: "assert", check: "text", locator: { by: "role", role: "link", value: "Cart", exact: true }, expected: "1", source: "expected:1" },
    ]);
    const failed = (received: string) => ({
        outcome: "failed",
        failedStep: 3,
        error: `Error: expect(locator).toContainText(expected) failed\n\nLocator: getByRole('link', { name: 'Cart', exact: true })\nExpected substring: "1"\nReceived string: "${received}"`,
        requests: [],
    });

    it("the badge showed 0 after adding an item: the application's answer, not the test's fault", () => {
        expect(ownCheckFault(spec, [failed("0"), failed("0"), failed("0")])).toBeUndefined();
    });
    it("a link whose own text is its name (“Cart”) still cannot contain the count: the test's fault", () => {
        expect(ownCheckFault(spec, [failed("Cart"), failed("Cart")])).toMatch(/no element can be both/);
    });
});

describe("detection-2: an address pattern with a wildcard inside is stated by the address it stands for", () => {
    const spec = web(
        [
            { action: "navigate", url: "/orders" },
            { action: "click", locator: { by: "role", role: "link", value: "Edit" } },
            { action: "assert", check: "urlPattern", expected: "/orders/*/edit", source: "expected:1" },
        ],
        "Edit opens the order's edit page",
    );
    it("“/orders/*/edit” against “… opens /orders/42/edit”: stated", () => {
        expect(judgePageCheck({ spec, failedStep: 3, cited: "Pressing Edit opens the order's edit page at /orders/42/edit" })).toBeUndefined();
    });
    it("a text that names no such address: unstated", () => {
        expect(judgePageCheck({ spec, failedStep: 3, cited: "Pressing Edit opens a form" })).toEqual({ unstated: true });
    });
});

describe("detection-4: a test that deletes with a trash control did delete", () => {
    const steps = (control: Record<string, unknown>) => [
        { action: "navigate", url: "/notes" },
        { action: "click", locator: control },
        { action: "click", locator: { by: "role", role: "button", value: "Confirm" } },
        { action: "assert", check: "hidden", locator: { by: "text", value: "Groceries" }, source: "expected:1" },
    ];
    const failed = [{ outcome: "failed", failedStep: 4, error: "Error: expect(locator).toBeHidden() failed", requests: [] }];
    it("“Move to trash”, or a trash icon found by its class: the note still shown is the application's answer", () => {
        expect(ownCheckFault(web(steps({ by: "role", role: "button", value: "Move to trash" }), "Delete a note"), failed)).toBeUndefined();
        expect(ownCheckFault(web(steps({ by: "css", value: ".note .btn-trash" }), "Remove a note from the list"), failed)).toBeUndefined();
    });
    it("a test that only presses Edit never deleted: the test's fault", () => {
        expect(ownCheckFault(web(steps({ by: "role", role: "button", value: "Edit" }), "Delete a note"), failed)).toMatch(/none of its steps does it/);
    });
});

describe("detection-5: bench scoring, a test with two platform findings", () => {
    const trial = { findings: [{ id: "t1", category: "confirmed", defects: ["BS-01"] }], metrics: { precision: 1, cost: 1, durationMs: 1 } } as unknown as BenchAppResult;
    const f = (id: string, state: VerifiedFinding["state"]): VerifiedFinding => ({ id, testId: "t1", state, reason: "r", groupId: null, findingClass: null, confidence: "high" });
    it("the confirmed one counts for the harness-confirmed test, whichever is listed last", () => {
        // The total check was confirmed; a later run of the same test failed at another check, which did not come back.
        expect(verifyScore(trial, { findings: [f("f1", "confirmed"), f("f2", "unconfirmed")], added: { cost: null, durationMs: null } }).V2).toMatchObject({ value: 1, n: 1 });
    });
});

describe("detection-6: page basics count the main headings the page shows", () => {
    // The check's own in-page function, run against a stand-in document: two layouts, the phone one display:none at this size.
    const basics = async (h1s: Array<{ shown: boolean }>) => {
        const doc = {
            title: "Shop",
            documentElement: { getAttribute: () => "en" },
            querySelector: () => ({}),
            querySelectorAll: () => h1s.map((h) => ({ checkVisibility: () => h.shown })),
        };
        const page = {
            waitForLoadState: async () => undefined,
            evaluate: async (fn: () => unknown) => {
                const g = globalThis as { document?: unknown };
                const before = g.document;
                g.document = doc;
                try {
                    return fn();
                } finally {
                    g.document = before;
                }
            },
        } as unknown as Page;
        return loadHealthRuntime().healthAssert(page, { origin: "http://shop.test", errors: [], failed: [], insecure: [] }, "pageBasics").then(() => undefined, (e: Error) => e.message);
    };
    it("one shown heading and a display:none copy: one main heading, passes", async () => {
        expect(await basics([{ shown: true }, { shown: false }])).toBeUndefined();
    });
    it("only a hidden heading: no main heading; two shown: two", async () => {
        expect(await basics([{ shown: false }])).toContain("The page has no main heading");
        expect(await basics([{ shown: true }, { shown: true }])).toContain("The page has 2 main headings");
    });
});

describe("detection-3: Check the fix fails at another step than the bug's check", () => {
    let platform: Platform;
    let dir = "";
    let store: CandidateFindingStore;
    beforeAll(() => {
        for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-r8-detection-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "r8-detection-secret-key-0123456789abcdef", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
        store = new CandidateFindingStore(platform.sql);
    });
    afterAll(() => {
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const total = { action: "assert", check: "exactText", locator: { by: "testId", value: "total" }, expected: "$21.00", source: "R-2" };
    const steps = [{ action: "navigate", url: "/cart" }, { action: "assert", check: "visible", locator: { by: "role", role: "button", value: "Checkout" } }, total];
    const failAt = (index: number, error: string): ScriptRun => ({
        testId: "WEB-001",
        status: "failed",
        durationMs: 1,
        failedStepIndex: index,
        steps: [...Array.from({ length: index }, (_, i) => ({ index: i, title: `${i + 1}. step`, status: "passed" as const })), { index, title: `${index + 1}. check`, status: "failed" as const, error }],
        artifacts: [],
        responses: [],
        notes: ["Attempt 1 of 1: the test never signs in"],
    });
    const wrongTotal = 'Error: expect(locator).toHaveText(expected) failed\nExpected: "$21.00"\nReceived: "$16.75"';

    async function confirmed(name: string) {
        const projectId = String(platform.repo.createProject({ name }).id);
        const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5591", { ...DEFAULT_JOB_OPTIONS });
        const suiteId = platform.repo.getOrCreateSuite(projectId, "Cart", "cart");
        const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Cart total", kind: "web", category: "Cart", source: { origin: "browser-agent", requirements: ["R-2"] }, steps });
        const id = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec, framework: "playwright", validationStatus: "VALIDATED" });
        const job = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [id] });
        const t = platform.repo.getTest(id)!;
        const [f] = await harvestExecutionFindings(store, { projectId, jobId: job.id, failed: [{ test: { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: failAt(2, wrongTotal) }] });
        platform.repo.setJobStatus(job.id, "COMPLETED");
        // The verification's attempts: the total check (step 3) failed the same way 3 of 3.
        const attempt = { outcome: "failed", failedStep: 3, check: "exactText", target: "total", value: "$21.00", error: wrongTotal, requests: [] };
        await store.transition(projectId, f!.id, { to: "verification_pending", by: "engine" });
        await store.transition(projectId, f!.id, { to: "reproduced", by: "engine", set: { attempts: [attempt, attempt, attempt], confidence: { confidence: "high", factors: [] } as never } });
        await store.transition(projectId, f!.id, { to: "confirmed", by: "engine" });
        const claimed = await claimFix(platform, projectId, { findingIds: [f!.id], by: "person", source: "Dana" });
        return { projectId, findingId: f!.id, job: platform.repo.getJob(claimed.jobId!)! };
    }

    it("the Checkout button is missing now (step 2): the total check never ran, so it is not “still reproduces”", async () => {
        const s = await confirmed("Fix elsewhere shop");
        const missing = "Error: expect(locator).toBeVisible() failed\nLocator: getByRole('button', { name: 'Checkout' })\nExpected: visible\nReceived: hidden";
        const execute: VerifyDeps["execute"] = async () => [failAt(1, missing), failAt(1, missing), failAt(1, missing)];
        const [out] = await checkFix(platform, s.job, { execute });
        expect(out!.fixed).toBe(false);
        expect(out!.reason).not.toContain(STILL_REPRODUCES);
        expect(out!.reason).toMatch(/^Fix claimed — not checked: .*step 2.*the check the bug failed \(step 3\)/);
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("confirmed");
    });

    it("the total is still wrong (step 3): still reproduces", async () => {
        const s = await confirmed("Fix not done shop");
        const execute: VerifyDeps["execute"] = async () => [failAt(2, wrongTotal), failAt(2, wrongTotal), failAt(2, wrongTotal)];
        const [out] = await checkFix(platform, s.job, { execute });
        expect(out!.reason).toContain(STILL_REPRODUCES);
    });
});
