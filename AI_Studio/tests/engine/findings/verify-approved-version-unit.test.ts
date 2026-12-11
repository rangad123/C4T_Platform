/**
 * Verification runs the version of a test that runs run (review-store.ts pinRunVersions): a repair saved as a draft for review is
 * neither run nor verified. Re-check trials: a finding's replays ran its approved version while its verification attempts ran the
 * repair draft, so the two judged different tests.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { harvestExecutionFindings, verifyDepsOf, verifyFindings, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { ReviewStore } from "../../../src/platform/reviews/store.js";

let platform: Platform;
let dir = "";
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-verify-ver-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, API_KEY: "verify-approved-version-key", SECRET_KEY: "verify-approved-version-secret-0123456789ab", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const specAt = (url: string) =>
    TestSpecSchema.parse({
        testId: "WEB-001",
        title: "Registration refuses an invalid email",
        kind: "web",
        category: "Registration",
        source: { origin: "browser-agent" },
        steps: [
            { action: "navigate", url },
            { action: "assert", check: "visible", locator: { by: "text", value: "Enter a valid email address." } },
        ],
    });
const failed: ScriptRun = { testId: "WEB-001", status: "failed", durationMs: 1, failedStepIndex: 1, steps: [{ index: 0, title: "1. open", status: "passed" }, { index: 1, title: "2. check", status: "failed", error: "Error: expect(locator).toBeVisible() failed" }], artifacts: [], responses: [] };

/** A project whose test has `approved` steps; `draft` (when given) is saved after them as a repair after a failed run. */
async function seed(name: string, o: { aiReviewed: boolean; draft?: string }) {
    const projectId = String(platform.repo.createProject({ name }).id);
    new ReviewStore(platform.repo.db).setPolicy(projectId, { aiGenerated: o.aiReviewed }, "test");
    const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5599", { ...DEFAULT_JOB_OPTIONS }, { username: "qa", password: "pw-unused" });
    const suiteId = platform.repo.getOrCreateSuite(projectId, "Registration", "registration");
    const testId = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec: specAt("/register-approved"), framework: "playwright", validationStatus: "NEEDS_REVIEW", versionSource: "ai" });
    if (o.draft) platform.repo.updateTest(testId, { spec: specAt(o.draft), versionSource: "healing" });
    const job = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [testId] });
    const t = platform.repo.getTest(testId)!;
    const [finding] = await harvestExecutionFindings(new CandidateFindingStore(platform.sql), { projectId, jobId: job.id, failed: [{ test: { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: failed }] });
    return { testId, job, finding: finding! };
}

/** Runs verification with an executor double that records the scripts it was given. */
async function scriptsVerified(s: Awaited<ReturnType<typeof seed>>): Promise<string[]> {
    const seen: string[] = [];
    const execute: VerifyDeps["execute"] = async (_a, batch, _e, opts) => {
        seen.push(...batch.scripts.map((x) => x.content));
        return Array.from({ length: opts.attempts ?? 1 }, () => failed);
    };
    await verifyFindings({ ...verifyDepsOf(platform, s.job, { execute }), findings: [s.finding], attempts: 2 });
    return seen;
}

describe("verification runs the approved version", () => {
    it("a repair waiting for review is not verified: the attempts run the approved steps, as the runs do", async () => {
        const s = await seed("draft-waiting", { aiReviewed: false, draft: "/register-repair-draft" });
        const versions = new ReviewStore(platform.repo.db);
        expect(versions.latest(s.testId)?.state).toBe("draft");
        expect(platform.repo.getTest(s.testId)!.spec.steps[0]).toMatchObject({ url: "/register-repair-draft" });
        const scripts = await scriptsVerified(s);
        expect(scripts.length).toBeGreaterThan(0);
        for (const c of scripts) {
            expect(c).toContain("/register-approved");
            expect(c).not.toContain("/register-repair-draft");
        }
    });

    it("a test with no approved version yet is verified as it is (its only version)", async () => {
        const s = await seed("no-approval-yet", { aiReviewed: true });
        expect(new ReviewStore(platform.repo.db).approved(s.testId)).toBeUndefined();
        const scripts = await scriptsVerified(s);
        expect(scripts.length).toBeGreaterThan(0);
        for (const c of scripts) expect(c).toContain("/register-approved");
    });
});
