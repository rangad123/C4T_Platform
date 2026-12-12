/**
 * Regression intelligence (Phase 6 X1, spec G6), browser-free: the attempts are a scripted executor, everything else is the real platform
 * (SQLite, routes by inject). G6: Fixed only after passing attempts on the fixed build; a "Fixes #n" pull request that does not fix is not
 * Fixed ("Fix claimed — still reproduces"); a fixed Confirmed finding's test is added to the Regression suite; reopen on return. Also:
 * only an issue reference or a person links a fix (a mention or a change near the finding does not), the related tests are a
 * recommendation (nothing selected or run), and only the engine makes a finding Fixed.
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
import type { CodeHostStore } from "../../../src/platform/code-host/store.js";
import { checkFix, checkFixesOfDeployment, claimFix, findingsFixedBy, fixReferences, reopenReturned, REGRESSION_SUITE, STILL_REPRODUCES } from "../../../src/platform/findings/regression-service.js";
import { harvestExecutionFindings, verifyAfterJob, type VerifyDeps } from "../../../src/platform/findings/verify-service.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { getScheduleServices } from "../../../src/platform/automation/schedule-services.js";
import { RECOMMENDATION_NOTE } from "../../../src/platform/selection/preview.js";
import { buildServer } from "../../../src/platform/server.js";
import { SuiteStore } from "../../../src/platform/runs/suite-store.js";

const KEY = "regression-owner-key-5e6f7a8b";
const HEAD = "a".repeat(40);
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let store: CandidateFindingStore;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-regression-"));
    // Findings verification (on by default) would settle a reopened finding at once here (no app to run against); these tests check the moves themselves.
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "regression-test-secret-key-0123456789", API_KEY: KEY, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", VERIFY_FINDINGS: "false" }));
    server = await buildServer(platform);
    await server.ready();
    store = new CandidateFindingStore(platform.sql);
});

afterAll(async () => {
    await server?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

// The written expected result states the amounts the checks expect (eng-fix3: an unstated amount waits for a person).
const check = { action: "assert", check: "exactText", locator: { by: "testId", value: "total" }, expected: "$21.00", source: "R-2" };
const web = (testId: string, title: string, page: string) =>
    TestSpecSchema.parse({ testId, title, kind: "web", category: "Cart", source: { origin: "browser-agent", requirements: ["R-2"] }, expectedResults: ["The total is $21.00 (rule R-2)"], steps: [{ action: "navigate", url: page }, check] });

const run = (testId: string, outcome: "pass" | "fail", i: number, n: number): ScriptRun => ({
    testId,
    status: outcome === "pass" ? "passed" : "failed",
    durationMs: 1,
    failedStepIndex: outcome === "pass" ? -1 : 1,
    steps: [
        { index: 0, title: "1. navigate", status: "passed" },
        { index: 1, title: "2. check", status: outcome === "pass" ? "passed" : "failed", ...(outcome === "fail" ? { error: 'Error: expect(locator).toHaveText(expected) failed. Expected "$21.00", received "$16.75"' } : {}) },
    ],
    artifacts: [],
    responses: [],
    notes: [`Attempt ${i} of ${n}: the test never signs in`],
});
/** The attempts' outcomes, in order; records what each call was asked. */
const scripted = (outcomes: Array<"pass" | "fail">, asked: unknown[] = []): VerifyDeps["execute"] => async (_a, batch, _e, opts) => {
    asked.push(opts);
    const id = batch.scripts[0]!.testId;
    return outcomes.map((o, i) => run(id, o, i + 1, outcomes.length));
};

interface Seed {
    projectId: string;
    bug: string;
    related: string;
    findingId: string;
}

/** A project with a confirmed bug (its test failed in a run), a test of the same page, one of another page, and an issue #12 filed from it. */
async function seed(name: string, repo = "acme/shop"): Promise<Seed> {
    const projectId = String(platform.repo.createProject({ name }).id);
    const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5591", { ...DEFAULT_JOB_OPTIONS });
    const suiteId = platform.repo.getOrCreateSuite(projectId, "Cart", "cart");
    const add = (spec: ReturnType<typeof web>) => platform.repo.insertTest({ projectId, suiteId, jobId: null, spec, framework: "playwright", validationStatus: "VALIDATED" });
    const bugSpec = web("WEB-001", "Cart total of two lines", "/cart");
    const bug = add(bugSpec);
    const related = add(web("WEB-002", "Cart shows its lines", "/cart"));
    add(web("WEB-003", "About page", "/about"));
    const job = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [bug] });
    const t = platform.repo.getTest(bug)!;
    const [f] = await harvestExecutionFindings(store, { projectId, jobId: job.id, failed: [{ test: { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: run("WEB-001", "fail", 1, 1) }] });
    platform.repo.setJobStatus(job.id, "COMPLETED");
    await store.transition(projectId, f!.id, { to: "verification_pending", by: "engine" });
    await store.transition(projectId, f!.id, { to: "reproduced", by: "engine", set: { confidence: { confidence: "high", factors: [] } as never } });
    await store.transition(projectId, f!.id, { to: "confirmed", by: "engine" });
    platform.db.run("INSERT INTO issue_links (id, test_case_id, integration_id, provider, external_id, url, title, created_at) VALUES (?,?,?,?,?,?,?,?)", `link-${projectId}`, bug, null, "github", "#12", `https://github.com/${repo}/issues/12`, "Cart total", new Date().toISOString());
    return { projectId, bug, related, findingId: f!.id };
}

/** A connected repository whose pull request #5 (head HEAD) has these commit messages. */
const codeHost = (messages: string[], title = "Cart fixes"): CodeHostStore =>
    ({ client: () => ({ pr: async () => ({ number: 5, title }), commits: async () => messages.map((message, i) => ({ sha: String(i).repeat(40), message })) }), get: () => ({ owner: "acme", repo: "shop" }) }) as never;
const prOpened = (projectId: string) =>
    platform.db.run("INSERT INTO pr_events (id, project_id, delivery_id, event, action, pr, head_sha, received_at) VALUES (?,?,?,?,?,?,?,?)", `ev-${projectId}`, projectId, `d-${projectId}`, "pull_request", "opened", 5, HEAD, new Date().toISOString());
const jobsOf = (projectId: string) => platform.db.all<{ id: string; options_json: string }>("SELECT id, options_json FROM generation_jobs WHERE project_id = ? ORDER BY created_at", projectId);
const reasons = async (s: Seed) => (await store.history(s.projectId, s.findingId)).map((e) => e.reason ?? "");
const regressionTests = async (projectId: string) => {
    const suite = await new SuiteStore(platform.sql).findByName(projectId, REGRESSION_SUITE);
    return suite ? new SuiteStore(platform.sql).testIds(suite.id) : [];
};

describe("fix references", () => {
    it("reads Fixes, Closes and Resolves #n, not a plain mention", () => {
        expect(fixReferences("Fixes #12\ncloses #3, resolved: #3. See #40; fix #7")).toEqual(["#12", "#3", "#7"]);
        expect(fixReferences("Refactor the cart, see #12 and PR #9")).toEqual([]);
    });
});

describe("a pull request that says it fixes a filed bug", () => {
    it("is checked on the deployed build: Fixed only when every attempt passes, and its test joins the Regression suite", async () => {
        const s = await seed("Fixed shop");
        prOpened(s.projectId);
        const claimed = await checkFixesOfDeployment(platform, codeHost(["Recount the last line", "Fixes #12"]), s.projectId, HEAD);
        expect(claimed.jobId, JSON.stringify(claimed)).toBeTruthy();
        const job = platform.repo.getJob(claimed.jobId!)!;
        expect(job.options).toMatchObject({ mode: "verify", testIds: [s.bug], fixCheck: { findingIds: [s.findingId], by: "issue", source: "pull request #5", headSha: HEAD } });
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("confirmed");

        const asked: unknown[] = [];
        const done = await checkFix(platform, job, { execute: scripted(["pass", "pass", "pass"], asked) });
        expect(done).toMatchObject([{ id: s.findingId, fixed: true, related: [s.related] }]);
        expect(asked).toMatchObject([{ attempts: 3, video: false }]);
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("fixed");
        const said = await reasons(s);
        expect(said).toContainEqual(expect.stringMatching(/^Fix claimed by pull request #5: it is checked on the fixed build/));
        expect(said).toContainEqual(expect.stringMatching(/^Fixed: it passed in 3 of 3 attempts .* on the build of aaaaaaa, after the fix pull request #5 claimed\.$/));
        expect(said.at(-1)).toContain(`Its test WEB-001 is in the “${REGRESSION_SUITE}” suite now. Tests of the same area to run next: WEB-002. ${RECOMMENDATION_NOTE}`);
        expect(await regressionTests(s.projectId)).toEqual([s.bug]);
        // The related tests are a recommendation: no run was started for them, and nothing is selected.
        expect(jobsOf(s.projectId)).toHaveLength(2);
        expect(platform.db.all("SELECT id FROM pr_selections WHERE project_id = ?", s.projectId)).toHaveLength(0);
        // Fixed is closed: another claim is refused.
        expect((await claimFix(platform, s.projectId, { findingIds: [s.findingId], by: "person", source: "Dana" })).refused[0]!.why).toMatch(/this one is Fixed/);

        // The bug comes back: a run in which its test fails reopens it (onJobFinished), and the channels hear of it; a passing run does not.
        const appId = platform.repo.getLatestApplicationPublic(s.projectId)!.id as string;
        const again = async (status: "passed" | "failed") => {
            const r = await platform.repo.createJob(s.projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.bug] });
            platform.repo.addExecution({ testId: s.bug, scriptId: null, jobId: r.id, attempt: 1, status, durationMs: 1, startedAt: new Date().toISOString(), steps: [] });
            platform.repo.setJobStatus(r.id, "COMPLETED");
            return platform.repo.getJob(r.id)!;
        };
        expect(await reopenReturned(platform, await again("passed"))).toEqual([]);
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("fixed");
        const back = await again("failed");
        await getScheduleServices(platform).onJobFinished(back);
        await getScheduleServices(platform).flush();
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("verification_pending");
        expect((await reasons(s)).at(-1)).toBe(`Reopened: the bug came back (WEB-001 failed again in run ${back.id.slice(0, 8)}).`);
    });

    it("that does not fix it leaves it Confirmed: Fix claimed — still reproduces, and no Regression test", async () => {
        const s = await seed("Still broken shop");
        prOpened(s.projectId);
        const claimed = await checkFixesOfDeployment(platform, codeHost([], "Fixes #12: recount the cart"), s.projectId, HEAD);
        const done = await checkFix(platform, platform.repo.getJob(claimed.jobId!)!, { execute: scripted(["pass", "fail", "pass"]) });
        expect(done).toMatchObject([{ fixed: false }]);
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("confirmed");
        expect((await reasons(s)).at(-1)).toMatch(new RegExp(`^${STILL_REPRODUCES}: it failed the same way in 1 of 3 attempts on the build of aaaaaaa \\(pull request #5\\)\\.`));
        expect(await regressionTests(s.projectId)).toEqual([]);
    });

    it("whose attempts cannot run is not Fixed either", async () => {
        const s = await seed("Runner off shop");
        const claimed = await claimFix(platform, s.projectId, { findingIds: [s.findingId], by: "issue", source: "pull request #5", headSha: HEAD });
        const done = await checkFix(platform, platform.repo.getJob(claimed.jobId!)!, { execute: async () => { throw new Error("The runner is offline."); } });
        expect(done).toMatchObject([{ fixed: false, reason: "Fix claimed — not checked: The runner is offline." }]);
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("confirmed");
    });
});

describe("what links a fix", () => {
    it("only a Fixes reference to an issue of this repository filed from the finding; a mention, another issue or another repository does not", async () => {
        const s = await seed("Linked shop");
        const other = await seed("Other repository shop", "someone/else");
        expect((await findingsFixedBy(platform, s.projectId, "Fixes #12", { owner: "acme", repo: "shop" })).map((f) => f.id)).toEqual([s.findingId]);
        expect(await findingsFixedBy(platform, s.projectId, "Touches /cart, the page of #12", { owner: "acme", repo: "shop" })).toEqual([]);
        expect(await findingsFixedBy(platform, s.projectId, "Fixes #13", { owner: "acme", repo: "shop" })).toEqual([]);
        expect(await findingsFixedBy(platform, other.projectId, "Fixes #12", { owner: "acme", repo: "shop" })).toEqual([]);
        // A pull request that only changes the finding's area (the impact analysis lists it) claims nothing: no check is queued.
        prOpened(s.projectId);
        expect(await checkFixesOfDeployment(platform, codeHost(["Rework the cart page"]), s.projectId, HEAD)).toEqual({ skipped: "Pull request #5 names no issue filed from a confirmed finding (“Fixes #n”)." });
        expect(jobsOf(s.projectId)).toHaveLength(1);
        // A deployment of a commit that is no pull request's head is not traced.
        expect((await checkFixesOfDeployment(platform, codeHost(["Fixes #12"]), s.projectId, "b".repeat(40))).skipped).toMatch(/No pull request/);
    });

    it("an issue filed for one finding of a test claims that finding only, not the test's other bug", async () => {
        const s = await seed("Two bugs shop");
        const f1 = (await store.get(s.projectId, s.findingId))!;
        const f2 = (await store.upsert({ projectId: s.projectId, testId: s.bug, finding: { ...f1.finding, fingerprint: "2".repeat(64) } })).finding.id;
        await store.transition(s.projectId, f2, { to: "verification_pending", by: "engine" });
        await store.transition(s.projectId, f2, { to: "needs_manual_review", by: "engine" });
        platform.db.run("UPDATE issue_links SET finding_id = ? WHERE id = ?", s.findingId, `link-${s.projectId}`);
        platform.db.run("INSERT INTO issue_links (id, test_case_id, finding_id, integration_id, provider, external_id, url, title, created_at) VALUES (?,?,?,?,?,?,?,?,?)", `link2-${s.projectId}`, s.bug, f2, null, "github", "#13", "https://github.com/acme/shop/issues/13", "Coupon", new Date().toISOString());
        const repo = { owner: "acme", repo: "shop" };
        expect((await findingsFixedBy(platform, s.projectId, "Fixes #12", repo)).map((f) => f.id)).toEqual([s.findingId]);
        expect((await findingsFixedBy(platform, s.projectId, "Fixes #13", repo)).map((f) => f.id)).toEqual([f2]);
    });

    it("a person's Check the fix queues the same check; nobody but the engine makes a finding Fixed", async () => {
        const s = await seed("Person shop");
        const call = (fid: string, body: unknown) => server.inject({ method: "POST", url: `/api/projects/${s.projectId}/findings/${fid}/transition`, headers: { "x-api-key": KEY }, payload: body as object });
        const res = await call(s.findingId, { action: "check_fix" });
        expect(res.statusCode, res.body).toBe(200);
        const jobId = (JSON.parse(res.body) as { fixCheck: { jobId: string } }).fixCheck.jobId;
        expect(platform.repo.getJob(jobId)!.options.fixCheck).toMatchObject({ findingIds: [s.findingId], by: "person" });
        expect((await store.history(s.projectId, s.findingId)).at(-1)).toMatchObject({ by: "person", from: "confirmed", to: "confirmed", reason: expect.stringMatching(/^Fix claimed by .*: it is checked on the fixed build/) });
        expect((await call(s.findingId, { action: "fixed" })).statusCode).toBe(400);
        await expect(store.transition(s.projectId, s.findingId, { to: "fixed", by: "person" })).rejects.toThrow(/Only the engine/);
        // A finding nobody stands behind yet is not checked for a fix.
        const fresh = (await store.upsert({ projectId: s.projectId, testId: s.related, finding: { ...(await store.get(s.projectId, s.findingId))!.finding, fingerprint: "f".repeat(64) } })).finding.id;
        const refused = await call(fresh, { action: "check_fix" });
        expect(refused.statusCode).toBe(409);
        expect(JSON.parse(refused.body).error).toMatch(/A fix is checked on a confirmed finding; this one is Candidate/);
    });
});

describe("one fix check at a time", () => {
    const active = (projectId: string) => platform.repo.listJobs(projectId).filter((j) => !["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(j.status));
    const call = (s: Seed, body: unknown) => server.inject({ method: "POST", url: `/api/projects/${s.projectId}/findings/${s.findingId}/transition`, headers: { "x-api-key": KEY }, payload: body as object });

    it("a double-clicked Check the fix queues one check, and the second click says why", async () => {
        const s = await seed("Double click shop");
        expect((await call(s, { action: "check_fix" })).statusCode).toBe(200);
        const again = await call(s, { action: "check_fix" });
        expect(again.statusCode).toBe(409);
        expect(again.json().error).toMatch(/still/);
        expect(active(s.projectId)).toHaveLength(1);
        expect((await reasons(s)).filter((r) => r.startsWith("Fix claimed by"))).toHaveLength(1);
    });

    it("Check the fix while another run of the project is going is refused (one active job per project)", async () => {
        const s = await seed("Busy shop");
        const appId = platform.repo.getLatestApplicationPublic(s.projectId)!.id as string;
        await platform.repo.createJob(s.projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.related] });
        expect((await call(s, { action: "check_fix" })).statusCode).toBe(409);
        expect(active(s.projectId)).toHaveLength(1);
    });

    it("a deployment's fix check while another run is going is queued behind it, and the finding says so", async () => {
        const s = await seed("Deploy busy shop");
        prOpened(s.projectId);
        const appId = platform.repo.getLatestApplicationPublic(s.projectId)!.id as string;
        const run = await platform.repo.createJob(s.projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.related] });
        const claimed = await checkFixesOfDeployment(platform, codeHost(["Fixes #12"]), s.projectId, HEAD);
        expect(claimed, JSON.stringify(claimed)).toMatchObject({ jobId: expect.any(String), refused: [] });
        expect(platform.repo.getJob(claimed.jobId!)).toMatchObject({ status: "QUEUED", options: { mode: "verify", fixCheck: { findingIds: [s.findingId], headSha: HEAD } } });
        expect(active(s.projectId)).toHaveLength(2);
        expect((await reasons(s)).at(-1)).toBe(`Fix claimed by pull request #5: it is checked on the fixed build (verification run ${claimed.jobId!.slice(0, 8)}), once run ${run.id.slice(0, 8)} has finished.`);
    });

    it("a fix check that ends before it gets to a finding (stopped or given up while queued) says so on the finding", async () => {
        const s = await seed("Given up shop");
        prOpened(s.projectId);
        const claimed = await checkFixesOfDeployment(platform, codeHost(["Fixes #12"]), s.projectId, HEAD);
        getScheduleServices(platform);
        expect(platform.repo.failQueuedJob(claimed.jobId!, "No runner took it in time.")).toBe(true);
        await getScheduleServices(platform).flush();
        expect((await reasons(s)).at(-1)).toBe(`Fix claimed — not checked: verification run ${claimed.jobId!.slice(0, 8)} ended before it got to this finding. No runner took it in time.`);
    });

    it("a deployment's fix check that cannot be queued says why on the finding", async () => {
        const s = await seed("Archived shop");
        prOpened(s.projectId);
        platform.db.run("UPDATE projects SET archived_at = ? WHERE id = ?", new Date().toISOString(), s.projectId);
        await expect(checkFixesOfDeployment(platform, codeHost(["Fixes #12"]), s.projectId, HEAD)).rejects.toThrow(/archived/);
        expect((await reasons(s)).at(-1)).toMatch(/^Fix claimed by pull request #5 — not checked: This project is archived/);
        expect(active(s.projectId)).toHaveLength(0);
    });

    it("two successful deployments of the same head (two deliveries) queue one check", async () => {
        const s = await seed("Two env shop");
        prOpened(s.projectId);
        const host = codeHost(["Fixes #12"]);
        const first = (await checkFixesOfDeployment(platform, host, s.projectId, HEAD))?.jobId;
        expect(first).toBeTruthy();
        expect((await checkFixesOfDeployment(platform, host, s.projectId, HEAD)).jobId).toBe(first);
        expect(active(s.projectId)).toHaveLength(1);
        expect((await reasons(s)).filter((r) => r.startsWith("Fix claimed"))).toHaveLength(1);
    });
});

describe("reopen in a project with many findings", () => {
    it("a Fixed finding whose test fails again is reopened even when 500 newer findings exist", async () => {
        const s = await seed("Busy findings shop");
        const claimed = await claimFix(platform, s.projectId, { findingIds: [s.findingId], by: "person", source: "Ana" });
        await checkFix(platform, platform.repo.getJob(claimed.jobId!)!, { execute: scripted(["pass", "pass", "pass"]) });
        platform.repo.setJobStatus(claimed.jobId!, "COMPLETED");
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("fixed");
        const base = (await store.get(s.projectId, s.findingId))!.finding;
        await new Promise((r) => setTimeout(r, 5));
        for (let i = 0; i < 500; i++) await store.upsert({ projectId: s.projectId, finding: { ...base, fingerprint: i.toString(16).padStart(64, "0") } });
        const appId = platform.repo.getLatestApplicationPublic(s.projectId)!.id as string;
        const later = await platform.repo.createJob(s.projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.bug] });
        platform.repo.addExecution({ testId: s.bug, scriptId: null, jobId: later.id, attempt: 1, status: "failed", durationMs: 1, startedAt: new Date().toISOString(), steps: [] });
        platform.repo.setJobStatus(later.id, "COMPLETED");
        await reopenReturned(platform, platform.repo.getJob(later.id)!);
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("verification_pending");
    }, 120_000);
});

describe("two runs of one project finish close together", () => {
    /** A candidate finding of WEB-001 found by run A, and a later run B; both finished, so each one's verification may start. */
    async function candidate(name: string) {
        const projectId = String(platform.repo.createProject({ name }).id);
        const appId = platform.repo.createApplication(projectId, "http://127.0.0.1:5591", { ...DEFAULT_JOB_OPTIONS });
        const suiteId = platform.repo.getOrCreateSuite(projectId, "Cart", "cart");
        const bug = platform.repo.insertTest({ projectId, suiteId, jobId: null, spec: web("WEB-001", "Cart total of two lines", "/cart"), framework: "playwright", validationStatus: "VALIDATED" });
        const jobA = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [bug] });
        const t = platform.repo.getTest(bug)!;
        const [f] = await harvestExecutionFindings(store, { projectId, jobId: jobA.id, failed: [{ test: { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, testKey: t.testKey, framework: t.framework }, run: run("WEB-001", "fail", 1, 1) }] });
        platform.repo.setJobStatus(jobA.id, "COMPLETED");
        const jobB = await platform.repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [bug] });
        platform.repo.setJobStatus(jobB.id, "COMPLETED");
        return { projectId, findingId: f!.id, jobA: platform.repo.getJob(jobA.id)!, jobB: platform.repo.getJob(jobB.id)! };
    }
    const gate = () => {
        let open!: () => void;
        const p = new Promise<void>((r) => (open = r));
        return { p, open };
    };
    /** Attempts that wait for the gate, and are counted. */
    const gated = (g: Promise<void>, outcomes: Array<"pass" | "fail">, calls: { n: number }): VerifyDeps["execute"] => async (_a, batch) => {
        calls.n++;
        await g;
        const id = batch.scripts[0]!.testId;
        return outcomes.map((o, i) => run(id, o, i + 1, outcomes.length));
    };

    it("a verification job given up after three lost workers settles its findings as Unconfirmed, with why", async () => {
        const s = await candidate("Lost worker shop");
        const vj = await platform.repo.createJob(s.projectId, s.jobA.applicationId, { ...DEFAULT_JOB_OPTIONS, mode: "verify", verifyJobId: s.jobA.id, testIds: [platform.repo.getTest((await store.get(s.projectId, s.findingId))!.testId!)!.id] });
        // Its third worker claimed it and moved the finding to Verification pending, then the process died.
        platform.db.run("UPDATE generation_jobs SET status = 'VALIDATING', attempts = 3, lease_owner = 'gone', lease_until = ? WHERE id = ?", Date.now() - 1000, vj.id);
        await store.transition(s.projectId, s.findingId, { to: "verification_pending", by: "engine" });
        platform.repo.reclaimStaleJobs();
        expect(platform.repo.getJob(vj.id)!.status).toBe("FAILED");
        for (let i = 0; i < 100 && (await store.get(s.projectId, s.findingId))!.state === "verification_pending"; i++) await new Promise((r) => setTimeout(r, 20));
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("unconfirmed");
        expect((await store.history(s.projectId, s.findingId)).at(-1)!.reason).toMatch(/lost track of its verification run/);
    });

    it("their verifications take turns: the finding is verified once and its verdict stands", async () => {
        const s = await candidate("Together shop");
        const gA = gate();
        const gB = gate();
        const calls = { n: 0 };
        const pA = verifyAfterJob(platform, s.jobA, { execute: gated(gA.p, ["fail", "fail", "fail"], calls) });
        const pB = verifyAfterJob(platform, s.jobB, { execute: gated(gB.p, ["fail", "fail", "fail"], calls) });
        await new Promise((r) => setTimeout(r, 100));
        gA.open();
        gB.open();
        const [rA] = await Promise.all([pA, pB]);
        expect(rA?.verified.map((v) => v.to)).toEqual(["reproduced"]);
        expect(calls.n).toBe(1);
        const h = await store.history(s.projectId, s.findingId);
        expect(h.map((e) => e.to)).not.toContain("unconfirmed");
        expect((await store.get(s.projectId, s.findingId))!.state).toBe("confirmed");
    });
});
