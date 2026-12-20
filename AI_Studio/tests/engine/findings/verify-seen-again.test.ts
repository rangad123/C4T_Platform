/**
 * Quality round 2026-12-11, lane verify: a finding verification could not judge is verified again when a later run finds it again
 * (verify-1, dedupe-severity-4), a Flaky one is not (owner item 7); the card reads the newest verification's files only (verify-8); the
 * attempts get the run's saved sign-in and test mailbox and say so (verify-2), as an API test's token does (verify-3); the headline is the failing check's (verify-7).
 * Real platform, scripted executor; no browser, no AI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { localExecutor } from "../../../src/engine/frameworks/index.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { SessionStore } from "../../../src/platform/environments/session-store.js";
import { fromCandidate } from "../../../src/platform/findings/adapters.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { verificationFiles } from "../../../src/platform/findings/report-facts.js";
import { verifyAfterJob, type EvidencePackage, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";

let platform: Platform;
let dir = "";
let store: CandidateFindingStore;
beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-verify-seen-again-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "verify-seen-again-secret-key-0123456789", SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false" }));
    store = new CandidateFindingStore(platform.sql);
});
afterAll(() => {
    vi.restoreAllMocks();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const ERROR = 'Error: expect(locator).toHaveText(expected) failed\n\nExpected string: "$21.00"\nReceived string: "$16.75"';
const spec = TestSpecSchema.parse({
    testId: "WEB-001",
    title: "Cart total",
    kind: "web",
    category: "Cart",
    source: { origin: "browser-agent", requirements: ["R-2"] },
    expectedResults: ["The total is $21.00 (rule R-2)"],
    steps: [{ action: "navigate", url: "/cart" }, { action: "assert", check: "exactText", locator: { by: "testId", value: "total" }, expected: "$21.00", source: "R-2" }],
});
const run = (outcome: "pass" | "fail", artifacts: ScriptRun["artifacts"] = []): ScriptRun => ({
    testId: "WEB-001",
    status: outcome === "pass" ? "passed" : "failed",
    durationMs: 1,
    failedStepIndex: outcome === "pass" ? -1 : 1,
    steps: [
        { index: 0, title: "1. navigate", status: "passed" },
        { index: 1, title: "2. check", status: outcome === "pass" ? "passed" : "failed", ...(outcome === "fail" ? { error: ERROR } : {}) },
    ],
    artifacts,
    responses: [],
});
/** Attempts in this order, one per call of `attempts`. */
const scripted = (outcomes: Array<"pass" | "fail">, artifacts?: (i: number) => ScriptRun["artifacts"]): VerifyDeps["execute"] => async (_a, _b, _e, opts) =>
    outcomes.slice(0, opts.attempts ?? 1).map((o, i) => run(o, artifacts?.(i)));

async function project(name: string) {
    const projectId = String(platform.repo.createProject({ name }).id);
    const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5596", { ...DEFAULT_JOB_OPTIONS }) as string;
    const suiteId = platform.repo.getOrCreateSuite(projectId, "Cart", "cart");
    const testId = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec, framework: "playwright", validationStatus: "VALIDATED" });
    /** A finished run of the test, failed (found again) or with no result of it. */
    const job = async (failed: boolean) => {
        const j = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [testId] });
        const r = run("fail");
        if (failed) platform.repo.addExecution({ testId, scriptId: null, jobId: j.id, attempt: 1, status: "failed", durationMs: 1, error: ERROR, startedAt: new Date().toISOString(), steps: r.steps });
        platform.repo.setJobStatus(j.id, "COMPLETED");
        return platform.repo.getJob(j.id)!;
    };
    const finding = async () => (await store.list(projectId)).find((f) => f.testId === testId)!;
    return { projectId, testId, job, finding };
}

describe("a finding seen again after verification could not judge it", () => {
    it("Unconfirmed because its attempts could not run is verified again when a later run finds it again (verify-1, dedupe-severity-4)", async () => {
        const s = await project("Seen again shop");
        await verifyAfterJob(platform, await s.job(true), { attempts: 3, execute: async () => { throw new Error("The runner went offline"); } });
        expect((await s.finding()).state).toBe("unconfirmed");
        let calls = 0;
        const execute: VerifyDeps["execute"] = async (...a) => (calls++, scripted(["fail", "fail", "fail"])(...a));
        const again = await s.job(true);
        await verifyAfterJob(platform, again, { attempts: 3, execute });
        expect(calls).toBe(1);
        const f = await s.finding();
        expect(f.seenCount).toBe(2);
        expect(f.state).toBe("confirmed");
        expect((await store.history(s.projectId, f.id)).map((e) => e.reason)).toContain(`Run ${again.id.slice(0, 8)} found it again, so it is verified again.`);
    });

    it("Flaky stays Flaky and is not run again (owner item 7: only Unconfirmed is verified again)", async () => {
        const s = await project("Flaky again shop");
        await verifyAfterJob(platform, await s.job(true), { attempts: 3, execute: scripted(["fail", "pass", "pass"]) });
        expect((await s.finding()).state).toBe("flaky");
        let calls = 0;
        await verifyAfterJob(platform, await s.job(true), { attempts: 3, execute: async (...a) => (calls++, scripted(["fail", "fail", "fail"])(...a)) });
        expect(calls).toBe(0);
        expect((await s.finding()).state).toBe("flaky");
    });
});

describe("evidence of two verifications of one finding (verify-8)", () => {
    it("the card and report read the newest verification only, and each file has one row", async () => {
        const s = await project("Two verifications shop");
        const shot = path.join(dir, "shot.png");
        fs.writeFileSync(shot, "png");
        await verifyAfterJob(platform, await s.job(true), { attempts: 3, execute: scripted(["fail", "pass", "pass"], (i) => (i === 0 ? [{ kind: "screenshot", path: shot }] : [])) });
        const f = await s.finding();
        expect(f.state).toBe("flaky");
        expect(verificationFiles(platform.repo.db, f, "screenshot")).toHaveLength(1);
        // A person asks for it to be verified again; the next run (which did not fail it) verifies it, and every attempt passes.
        await store.transition(s.projectId, f.id, { to: "verification_pending", by: "person", reason: "Check it again." });
        await new Promise((r) => setTimeout(r, 5));
        await verifyAfterJob(platform, await s.job(false), { attempts: 3, execute: scripted(["pass", "pass", "pass"]) });
        expect((await s.finding()).state).toBe("unconfirmed");
        expect(verificationFiles(platform.repo.db, f, "screenshot")).toEqual([]);
        const packages = verificationFiles(platform.repo.db, f, "evidence");
        expect(packages).toHaveLength(3);
        for (const p of packages) expect((JSON.parse((await platform.store.getBytes(p.path)).toString("utf8")) as EvidencePackage).outcome).toBe("passed");
        const rows = platform.repo.db.all<{ path: string; n: number }>("SELECT path, COUNT(*) AS n FROM artifacts WHERE test_case_id = ? GROUP BY path", s.testId);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => Number(r.n) === 1)).toBe(true);
    });
});

describe("the run's saved sign-in and test mailbox reach the attempts (verify-2, owner item 3)", () => {
    it("verification on this machine gets the project's test mailbox, as the run's tests did", async () => {
        const s = await project("Mailbox shop");
        new SessionStore(platform.db, new SecretBox(platform.config.dataDir, platform.config.SECRET_KEY)).setMailbox(s.projectId, { kind: "inbound" });
        const seen: Array<{ mail?: unknown }> = [];
        const spy = vi.spyOn(localExecutor, "execute").mockImplementation(async (a, b, e, opts) => (seen.push(opts), scripted(["fail", "fail", "fail"])(a, b, e, opts)));
        try {
            await verifyAfterJob(platform, await s.job(true), { attempts: 3, inProcess: true });
        } finally {
            spy.mockRestore();
        }
        expect(seen).toHaveLength(1);
        expect(typeof seen[0]!.mail).toBe("function");
    });

    it("attempts that started signed in still confirm, and are recorded as the project's test account, not clean state", async () => {
        const s = await project("Saved sign-in shop");
        await verifyAfterJob(platform, await s.job(true), { attempts: 3, savedSignIn: true, execute: scripted(["fail", "fail", "fail"]) });
        const f = await s.finding();
        expect(f.state).toBe("confirmed");
        const packages = verificationFiles(platform.repo.db, f, "evidence");
        expect(packages).toHaveLength(3);
        const pkg = JSON.parse((await platform.store.getBytes(packages[0]!.path)).toString("utf8")) as EvidencePackage;
        expect(pkg.cleanState).toBe(false);
        expect(pkg.account).toBe("signed in as the project's test account (its saved sign-in)");
        expect((await store.history(s.projectId, f.id)).map((e) => e.reason ?? "").join(" ")).not.toMatch(/signed out/);
    });
});

describe("an API test that sends the project's token (verify-3, owner item 3)", () => {
    it("still reaches Reproduced, and its record names the project's test account, not clean state", async () => {
        const projectId = String(platform.repo.createProject({ name: "API token shop" }).id);
        const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5597", { ...DEFAULT_JOB_OPTIONS }) as string;
        const suiteId = platform.repo.getOrCreateSuite(projectId, "API", "api");
        const api = TestSpecSchema.parse({
            testId: "API-001",
            title: "Discount",
            kind: "api",
            category: "API",
            source: { origin: "openapi", requirements: ["4.1"] },
            steps: [{ action: "request", method: "GET", path: "/api/cart" }, { action: "assertResponse", check: "relation", expression: "discount == round(subtotal * 0.10)", source: "4.1" }],
        });
        expect(api.steps[0]).toMatchObject({ auth: "default" });
        const testId = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec: api, framework: "playwright-api", validationStatus: "VALIDATED" });
        const failing = (): ScriptRun => ({
            testId: "API-001", status: "failed", durationMs: 1, failedStepIndex: 1, artifacts: [], responses: [],
            steps: [{ index: 0, title: "1. request", status: "passed" }, { index: 1, title: "2. relation", status: "failed", error: "Relation check failed (4.1): discount == round(subtotal * 0.10). Values: discount = 0, subtotal = 100" }],
        });
        const job = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [testId] });
        platform.repo.addExecution({ testId, scriptId: null, jobId: job.id, attempt: 1, status: "failed", durationMs: 1, error: failing().steps[1]!.error, startedAt: new Date().toISOString(), steps: failing().steps });
        platform.repo.setJobStatus(job.id, "COMPLETED");
        await verifyAfterJob(platform, platform.repo.getJob(job.id)!, { attempts: 3, execute: async (_a, _b, _e, o) => Array.from({ length: o.attempts ?? 1 }, failing) });
        const f = (await store.list(projectId)).find((x) => x.testId === testId)!;
        const reproduced = (await store.history(projectId, f.id)).find((e) => e.to === "reproduced");
        expect(reproduced?.reason).toBe("The same check failed the same way in 3 of 3 attempts, as the project's test account (its API requests send the project's token or sign-in).");
        const pkg = JSON.parse((await platform.store.getBytes(verificationFiles(platform.repo.db, f, "evidence")[0]!.path)).toString("utf8")) as EvidencePackage;
        expect(pkg.cleanState).toBe(false);
        expect(pkg.account).toBe("as the project's test account (its API requests send the project's token or sign-in)");
    });
});

describe("the headline and the expected result come from one check (verify-7)", () => {
    it("attempts that fail another check than the stored one take that check's observation", async () => {
        const two = TestSpecSchema.parse({
            ...spec,
            expectedResults: ["The total is $21.00", "The cart shows 2 items"],
            steps: [
                { action: "navigate", url: "/cart" },
                { action: "assert", check: "exactText", locator: { by: "testId", value: "total" }, expected: "$21.00", source: "expected:1" },
                { action: "assert", check: "exactText", locator: { by: "testId", value: "count" }, expected: "2 items", source: "expected:2" },
            ],
        });
        const failsCount = { outcome: "failed" as const, failedStep: 3, check: "exactText", target: "count", value: "2 items", error: 'Error: expect(locator).toHaveText(expected) failed\n\nExpected string: "2 items"\nReceived string: "1 item"', requests: [], stack: [] };
        const record = {
            id: "f-7", projectId: "p-7", testId: "t-7", state: "confirmed", fingerprint: "x", firstSeenAt: "2026-12-11T00:00:00.000Z", attempts: [failsCount, failsCount, failsCount],
            finding: { expected: { text: "The total is $21.00", source: "expected:1" }, observed: 'Expected "$21.00", got "$16.75"', capture: "captured", independence: "independent", confidence: "high", replays: [], evidence: { screenshots: [], requests: [], console: [] } },
        } as never;
        const v = fromCandidate(record, { id: "t-7", title: "Cart", spec: two });
        expect(v.expected.text).toBe("The cart shows 2 items");
        expect(v.observed).toContain("1 item");
        expect(v.observed).not.toContain("16.75");
    });
});
