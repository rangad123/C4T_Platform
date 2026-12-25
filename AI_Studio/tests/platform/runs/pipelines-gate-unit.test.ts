/**
 * What a team's pipeline is told about a run (quality round 3, audit lane "pipelines"), with no browser, no worker and no model:
 *  - a test the run left out (waiting for approval) is "not run", never its older result: in the deploy trigger's status and in
 *    the `ai-test` report (pipelines-1); one held because a shared part it uses changed fails the gate;
 *  - the deploy snippet handed out is a gate that works on any CI, and an empty commit is accepted (pipelines-2);
 *  - a run that failed part-way raises "run has failures" (pipelines-3);
 *  - "a test starts failing" still fires for a test that runs less often than the latest 40 runs (pipelines-7);
 *  - time spent waiting for a busy runner is not counted against the job's time limit, and the pipeline is told (pipelines-10);
 *  - owner decisions 2026-12-18: `--url` is for that run only (pipelines-6), a scheduled environment run alerts (pipelines-8), a
 *    deploy while the project is busy is queued (pipelines-9), the JUnit file follows `--fail-on` (pipelines-11), and the CI page
 *    links only to what exists (pipelines-12).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { getTriggerServices, RUNNER_BUSY } from "../../../src/platform/automation/trigger-services.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { HttpError } from "../../../src/platform/http/http-error.js";
import { summarizeJob } from "../../../src/platform/quality/trends.js";
import { triggeredEvents } from "../../../src/platform/alerts/channels.js";
import { jobDeadline, jobOverTime, runnerWaitMs } from "../../../src/platform/runs/job-runner.js";
import { collectTests, evaluateGate, heldNotRun, nothingRan, type CiReport, type CiTest } from "../../../src/cli/model.js";
import { renderJunit } from "../../../src/cli/render.js";
import { getScheduleServices } from "../../../src/platform/automation/schedule-services.js";
import { outcomeOfJob } from "../../../src/platform/automation/runbook-runner.js";
import { DEPENDENCY_CHANGED } from "../../../src/platform/reviews/approval-deps.js";
import { localClient } from "../../../src/cli/client.js";
import { curlExample } from "../../../web/src/features/triggers/triggers.js";
import { addTest, seedProject, seedRun, type Seed } from "../../fixtures/dashboard-seed.js";

let dataDir: string;
let platform: Platform;
let server: Awaited<ReturnType<typeof buildServer>>;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-pipelines-"));
    // No API key: the platform is open, as the `ai-test` local mode runs it.
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, SECRET_KEY: "pipelines-secret-key-0123456789" }));
    getTriggerServices(platform, { delivery: { backoffMs: [], timeoutMs: 1_000 } });
    server = await buildServer(platform);
}, 30_000);

afterAll(async () => {
    await server?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const call = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await server.inject({ method, url, payload: payload as never });
    return { status: res.statusCode, body: res.body && /^[{[]/.test(res.body) ? JSON.parse(res.body) : res.body };
};

/**
 * A finished deploy run of `a` and `b` in which only `a` ran: `b` waited for its first approval ("waiting") or was held because a shared
 * part it uses changed ("changed"), its status left by an older run.
 */
async function runWithHeldTest(s: Seed, bStatus: "VALIDATED" | "FAILED_VALIDATION", outcome: "waiting" | "changed" = "waiting") {
    const [a, b] = [s.tests.get("a")!, s.tests.get("b")!];
    const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [a, b], trigger: "deploy" });
    platform.repo.addExecution({ testId: a, scriptId: s.scripts.get("a")!, jobId: job.id, attempt: 1, status: "passed", durationMs: 5, startedAt: new Date().toISOString(), steps: [] });
    platform.repo.updateTest(a, { validationStatus: "VALIDATED", reason: null });
    platform.repo.updateTest(b, { validationStatus: bStatus, reason: bStatus === "VALIDATED" ? null : "Step failed: element not found" });
    // What the run records for a test with no approved version (reviews/store.ts pinRun).
    platform.db.run("INSERT INTO test_run_versions (job_id, test_case_id, version_id, version, outcome) VALUES (?,?,NULL,NULL,?)", job.id, b, outcome);
    platform.repo.setJobStatus(job.id, "COMPLETED");
    return platform.repo.getJob(job.id)!;
}

describe("a test the run left out is not run, never an older result (pipelines-1)", () => {
    it("the deploy trigger lists it under notRun with why, and not under failures", async () => {
        const s = seedProject(platform, "Shop");
        addTest(platform, s, "a");
        addTest(platform, s, "b");
        const triggers = getTriggerServices(platform);
        const { token, record } = triggers.store.create(s.projectId, { label: "CI" });
        const job = await runWithHeldTest(s, "FAILED_VALIDATION");
        triggers.store.addRun({ jobId: job.id, tokenId: record.id });
        const status = triggers.status(token, job.id);
        expect(status.notRun).toEqual([{ testId: "API-002", title: "Check b", why: "Waiting for approval: only approved versions run." }]);
        expect(status.failures).toEqual([]);
    });

    it("the ai-test report says not run for it, with why, while the test that ran passed", async () => {
        const s = seedProject(platform, "Shop CLI");
        addTest(platform, s, "a");
        addTest(platform, s, "b");
        await seedRun(platform, s, { a: "pass", b: "pass" }); // weeks ago, both passed
        const job = await runWithHeldTest(s, "VALIDATED");
        const tests = await collectTests(localClient(server), s.projectId, { files: false, jobId: job.id });
        expect(tests.map((t) => [t.testId, t.outcome, t.reason])).toEqual([
            ["API-001", "passed", undefined],
            ["API-002", "not_run", "Waiting for approval: only approved versions run."],
        ]);
    });

    it("a test held because a shared part changed fails the ai-test gate; one waiting for its first approval does not", async () => {
        const s = seedProject(platform, "Shop gate");
        addTest(platform, s, "a");
        addTest(platform, s, "b");
        const held = await runWithHeldTest(s, "VALIDATED", "changed");
        const tests = await collectTests(localClient(server), s.projectId, { files: false, jobId: held.id });
        expect(tests.find((t) => t.testId === "API-002")).toMatchObject({ outcome: "not_run", heldBack: true, reason: DEPENDENCY_CHANGED });
        expect(evaluateGate(tests, "high", true)).toMatchObject({ passed: false, reasons: [heldNotRun(1)], exitCode: 1 });
        expect(evaluateGate(tests, "high", false).passed).toBe(true); // --no-fail-on-failed-validation
        // A first draft's older failure decides nothing: it did not run.
        const s2 = seedProject(platform, "Shop gate draft");
        addTest(platform, s2, "a");
        addTest(platform, s2, "b");
        const draft = await runWithHeldTest(s2, "FAILED_VALIDATION");
        expect(evaluateGate(await collectTests(localClient(server), s2.projectId, { files: false, jobId: draft.id }), "high", true).passed).toBe(true);
    });

    it("the deploy trigger fails a run that left out a held test, and passes one that left out a first draft", async () => {
        const triggers = getTriggerServices(platform);
        const statusOf = async (name: string, outcome: "waiting" | "changed") => {
            const s = seedProject(platform, name);
            addTest(platform, s, "a");
            addTest(platform, s, "b");
            const { token, record } = triggers.store.create(s.projectId, { label: "CI" });
            const job = await runWithHeldTest(s, "VALIDATED", outcome);
            triggers.store.addRun({ jobId: job.id, tokenId: record.id });
            return triggers.status(token, job.id);
        };
        expect(await statusOf("Held deploy", "changed")).toMatchObject({ state: "failed", passed: false, message: `Failed: ${heldNotRun(1)}`, notRun: [{ testId: "API-002", why: DEPENDENCY_CHANGED }] });
        expect(await statusOf("Draft deploy", "waiting")).toMatchObject({ state: "passed", passed: true });
    });

    it("a run sequence's test step fails when its run left out a held test, and passes one that left out a first draft", async () => {
        const stepOf = async (name: string, outcome: "waiting" | "changed") => {
            const s = seedProject(platform, name);
            addTest(platform, s, "a");
            addTest(platform, s, "b");
            return outcomeOfJob(platform.repo, { type: "run" }, await runWithHeldTest(s, "VALIDATED", outcome));
        };
        expect(await stepOf("Held step", "changed")).toMatchObject({ status: "failed", reason: heldNotRun(1) });
        expect(await stepOf("Draft step", "waiting")).toMatchObject({ status: "passed" });
    });

    it("a run that held back every test says why, not that an emulator is missing", () => {
        const held = { outcome: "not_run", reason: "Waiting for approval: only approved versions run." } as CiTest;
        expect(nothingRan([held])).toBe("No tests were executed. (Waiting for approval: only approved versions run.)");
        expect(nothingRan([{ ...held, reason: undefined }])).toMatch(/Mobile tests need an emulator/);
    });

    it("a run whose every test was held because a shared part changed fails the gate (exit 1), as the help says", () => {
        const tests = [{ outcome: "not_run", heldBack: true, validation: "VALIDATED", reason: DEPENDENCY_CHANGED }] as CiTest[];
        expect(nothingRan(tests)).toBeUndefined();
        expect(evaluateGate(tests, "high", true)).toMatchObject({ passed: false, reasons: [heldNotRun(1)], exitCode: 1 });
        expect(nothingRan(tests, false)).toMatch(/^No tests were executed/); // --no-fail-on-failed-validation: nothing ran, exit 2
    });
});

describe("the deploy snippet (pipelines-2)", () => {
    it("an empty commit (the CI's commit variable is not set) still starts a run", async () => {
        const projectId = (await call("POST", "/api/projects", { name: "Deployed" })).body.id;
        const imp = await call("POST", `/api/projects/${projectId}/specs`, {
            baseUrl: "http://127.0.0.1:5533",
            validate: false,
            specs: [{ title: "Endpoint answers", kind: "api", category: "API", steps: [{ action: "request", method: "GET", path: "/api/ok" }, { action: "assertResponse", check: "status", expected: 200 }] }],
        });
        expect(imp.status, JSON.stringify(imp.body)).toBe(202);
        const token = (await call("POST", `/api/projects/${projectId}/triggers`, { label: "GitHub" })).body.token;
        const run = await call("POST", `/api/triggers/${token}/run`, { commit: "", environment: "staging" });
        expect(run.status, JSON.stringify(run.body)).toBe(202);
        expect(run.body).toMatchObject({ state: "queued", commit: null, environment: "staging" });
    });

    /** Runs the snippet with sh against a stand-in platform; its 20-second wait between status reads is shortened. */
    async function runSnippet(answers: { run: [number, unknown]; statuses: unknown[] }, env: Record<string, string>) {
        const seen: Array<{ method: string; url: string; body: string }> = [];
        let polls = 0;
        const fake = http.createServer((req, res) => {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                seen.push({ method: req.method!, url: req.url!, body });
                const [code, answer] = req.method === "POST" ? answers.run : [200, answers.statuses[Math.min(polls++, answers.statuses.length - 1)]];
                res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(answer));
            });
        });
        await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
        const origin = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
        const script = curlExample(origin, "aitt_tok").replace("sleep 20", "sleep 0");
        try {
            const out = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
                const child = spawn("sh", ["-c", script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });
                let stdout = "";
                child.stdout.on("data", (d) => (stdout += d));
                child.on("error", reject);
                child.on("close", (code) => resolve({ code, stdout }));
            });
            return { ...out, seen };
        } finally {
            fake.close();
        }
    }
    const started = [202, { jobId: "j1", state: "queued" }] as [number, unknown];

    it.skipIf(process.platform === "win32")("fails the step when the run fails, after waiting for it; sends the CI's commit", async () => {
        const r = await runSnippet({ run: started, statuses: [{ jobId: "j1", finished: false, passed: null }, { jobId: "j1", state: "failed", finished: true, passed: false, failures: [{ testId: "API-002" }] }] }, { GITHUB_SHA: "9b1f0c2" });
        expect(r.code).toBe(1);
        expect(JSON.parse(r.seen[0]!.body)).toEqual({ commit: "9b1f0c2", environment: "staging" });
        expect(r.seen.slice(1).map((s) => s.url)).toEqual(["/api/triggers/aitt_tok/status/j1", "/api/triggers/aitt_tok/status/j1"]);
        expect(r.stdout).toContain("API-002");
    });

    it.skipIf(process.platform === "win32")("passes when the run passed, and fails when the run could not start", async () => {
        const ok = await runSnippet({ run: started, statuses: [{ jobId: "j1", state: "passed", finished: true, passed: true, summary: { passed: 2 } }] }, { CI_COMMIT_SHA: "c0ffee1" });
        expect(ok.code).toBe(0);
        expect(JSON.parse(ok.seen[0]!.body).commit).toBe("c0ffee1");
        const busy = await runSnippet({ run: [409, { error: "Tests are already running for this project" }], statuses: [] }, {});
        expect(busy.code).toBe(1);
        expect(busy.stdout).toContain("Tests are already running");
        expect(busy.seen).toHaveLength(1);
    });

    it.skipIf(process.platform === "win32")("waits for a run sequence when the token is linked to one, and stops with the answer when it names no run", async () => {
        const rb = await runSnippet({ run: [202, { kind: "runbook", runId: "rb1", runbook: "Nightly", state: "running" }], statuses: [{ kind: "runbook", runId: "rb1", finished: true, passed: true }] }, {});
        expect(rb.code).toBe(0);
        expect(rb.seen.slice(1).map((s) => s.url)).toEqual(["/api/triggers/aitt_tok/status/rb1"]);
        const odd = await runSnippet({ run: [202, { state: "queued" }], statuses: [] }, {});
        expect(odd.code).toBe(1);
        expect(odd.stdout).toContain('"state":"queued"');
        expect(odd.seen).toHaveLength(1);
    });
});

describe("a scheduled run that died part-way (pipelines-3)", () => {
    it("raises run has failures, though every test it got to passed", async () => {
        const s = seedProject(platform, "Nightly stopped");
        addTest(platform, s, "a");
        addTest(platform, s, "b");
        const job = await seedRun(platform, s, { a: "pass" }, { jobStatus: "FAILED", error: jobOverTime(120) });
        const summary = summarizeJob(platform.repo, job, "low");
        expect(summary.jobError).toBe(jobOverTime(120));
        expect([...triggeredEvents(summary, "low").keys()]).toContain("run_failed");
    });
});

describe("a test that runs less often than the latest 40 runs (pipelines-7)", () => {
    it("is still newly failing when it fails after passing last time", async () => {
        const s = seedProject(platform, "Smoke and nightly");
        addTest(platform, s, "nightly");
        addTest(platform, s, "smoke");
        await seedRun(platform, s, { nightly: "pass", smoke: "pass" }, { daysAgo: 3 });
        for (let i = 0; i < 40; i++) await seedRun(platform, s, { smoke: "pass" }, { daysAgo: 2 });
        const tonight = await seedRun(platform, s, { nightly: "fail", smoke: "pass" }, { daysAgo: 1 });
        const summary = summarizeJob(platform.repo, tonight, "low");
        expect(summary.diff.newlyFailing.map((c) => c.key)).toEqual(["API-001"]);
        expect([...triggeredEvents(summary, "low").keys()]).toContain("regression");
    });
});

describe("waiting for a busy runner (pipelines-10)", () => {
    it("the wait before the runner takes the first task is measured, and until then it is still going", async () => {
        const s = seedProject(platform, "Runner wait");
        const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [] });
        expect(runnerWaitMs(platform.db, job.id, 5_000)).toBe(0); // a job run here
        const add = (id: string, created: number, claimed: number | null) =>
            platform.db.run("INSERT INTO agent_tasks (id, project_id, job_id, adapter_id, status, payload_enc, created_ms, claimed_ms) VALUES (?,?,?,?,?,?,?,?)", id, s.projectId, job.id, "playwright-api", claimed ? "running" : "queued", "x", created, claimed);
        add(`${job.id}-1`, 1_000, null);
        expect(runnerWaitMs(platform.db, job.id, 4_000)).toBe(3_000);
        platform.db.run("UPDATE agent_tasks SET claimed_ms = 2500 WHERE id = ?", `${job.id}-1`);
        add(`${job.id}-2`, 3_000, null); // a later chunk waiting does not count: the run had begun
        expect(runnerWaitMs(platform.db, job.id, 9_000)).toBe(1_500);
    });

    it("a later task that waits while none of the job's tasks runs is waiting too (r8-7)", async () => {
        const s = seedProject(platform, "Later wait");
        const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [] });
        const add = (id: string, status: string, created: number, claimed: number | null, finished: number | null) =>
            platform.db.run("INSERT INTO agent_tasks (id, project_id, job_id, adapter_id, status, payload_enc, created_ms, claimed_ms, finished_ms) VALUES (?,?,?,?,?,?,?,?,?)", id, s.projectId, job.id, "playwright-api", status, "x", created, claimed, finished);
        // First chunk: waited 1 s, ran 1 to 3 s. The platform worked 3 to 4 s. Second chunk: sent at 4 s, the runner busy elsewhere until 10 s.
        add(`${job.id}-1`, "done", 0, 1_000, 3_000);
        add(`${job.id}-2`, "queued", 4_000, null, null);
        expect(runnerWaitMs(platform.db, job.id, 7_000)).toBe(1_000 + 3_000);
        platform.db.run("UPDATE agent_tasks SET status = 'running', claimed_ms = 10000 WHERE id = ?", `${job.id}-2`);
        expect(runnerWaitMs(platform.db, job.id, 12_000)).toBe(1_000 + 6_000);
    });

    it("the time limit moves on by the time spent waiting for the runner", () => {
        vi.useFakeTimers();
        try {
            let over = 0;
            const t0 = Date.now();
            // The runner took the first task 1.5 s after it was sent; the limit is 0.2 s of running.
            const stop = jobDeadline(200, () => 1_500, () => (over = Date.now() - t0));
            vi.advanceTimersByTime(1_000);
            expect(over).toBe(0);
            vi.advanceTimersByTime(1_200);
            expect(over).toBe(1_700);
            stop();
            // With no wait it ends at the limit.
            let plain = 0;
            jobDeadline(50, () => 0, () => (plain = 1));
            vi.advanceTimersByTime(49);
            expect(plain).toBe(0);
            vi.advanceTimersByTime(1);
            expect(plain).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("the deploy trigger's status says why the run is waiting", async () => {
        const s = seedProject(platform, "Busy deploy");
        addTest(platform, s, "a");
        const triggers = getTriggerServices(platform);
        const { token, record } = triggers.store.create(s.projectId, { label: "CI" });
        const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.tests.get("a")!], trigger: "deploy" });
        triggers.store.addRun({ jobId: job.id, tokenId: record.id });
        platform.repo.setJobStatus(job.id, "VALIDATING");
        const note = "Waiting for the runner “Ann's laptop”: it is busy with another run. This run starts when it is free; its time limit starts then too.";
        platform.repo.addEvent(job.id, { stage: "validation", kind: "agent_waiting_busy", level: "info", message: note });
        // Without the runner's name: CI logs are read by more people than the project.
        expect(triggers.status(token, job.id)).toMatchObject({ state: "running", message: RUNNER_BUSY });
        expect(JSON.stringify(triggers.status(token, job.id))).not.toContain("Ann");
        platform.repo.addEvent(job.id, { stage: "validation", kind: "agent_task_started", level: "info", message: "Running on the runner “Ann's laptop”." });
        expect(triggers.status(token, job.id).message).toBeUndefined();
    });
});

describe("a pipeline's address is for its run only (pipelines-6)", () => {
    it("ai-test's --url and a deploy's url do not become the project's address", async () => {
        const s = seedProject(platform, "Preview", "http://127.0.0.1:6599");
        addTest(platform, s, "a");
        const v = await call("POST", `/api/projects/${s.projectId}/validation`, { baseUrl: "http://127.0.0.1:6601/pr-42/" });
        expect(v.status, JSON.stringify(v.body)).toBe(202);
        expect(platform.repo.getLatestApplicationPublic(s.projectId)?.url).toBe("http://127.0.0.1:6599");
        expect(platform.repo.getApplication(platform.repo.getJob(v.body.jobId)!.applicationId)?.url).toBe("http://127.0.0.1:6601/pr-42/");
        platform.repo.setJobStatus(v.body.jobId, "COMPLETED");

        const token = (await call("POST", `/api/projects/${s.projectId}/triggers`, { label: "Previews", allowUrl: true })).body.token;
        const run = await call("POST", `/api/triggers/${token}/run`, { url: "http://127.0.0.1:6602/" });
        expect(run.status, JSON.stringify(run.body)).toBe(202);
        expect(platform.repo.getApplication(platform.repo.getJob(run.body.jobId)!.applicationId)?.url).toBe("http://127.0.0.1:6602/");
        expect(platform.repo.getLatestApplicationPublic(s.projectId)?.url).toBe("http://127.0.0.1:6599");
    });

    it("the same preview address run again reuses its row, and the project keeps its own address", async () => {
        const s = seedProject(platform, "Preview again", "http://127.0.0.1:6599");
        addTest(platform, s, "a");
        const rows = () => platform.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM applications WHERE project_id = ?", s.projectId)!.n;
        const before = rows();
        const apps: string[] = [];
        for (let i = 0; i < 2; i++) {
            // A token starts one run every 30 seconds: a second pipeline's token.
            const token = (await call("POST", `/api/projects/${s.projectId}/triggers`, { label: `Previews ${i}`, allowUrl: true })).body.token;
            const run = await call("POST", `/api/triggers/${token}/run`, { url: "http://127.0.0.1:6602/" });
            expect(run.status, JSON.stringify(run.body)).toBe(202);
            apps.push(platform.repo.getJob(run.body.jobId)!.applicationId);
            platform.repo.setJobStatus(run.body.jobId, "COMPLETED");
            const v = await call("POST", `/api/projects/${s.projectId}/validation`, { baseUrl: "http://127.0.0.1:6603/" });
            expect(v.status, JSON.stringify(v.body)).toBe(202);
            apps.push(platform.repo.getJob(v.body.jobId)!.applicationId);
            platform.repo.setJobStatus(v.body.jobId, "COMPLETED");
        }
        expect(apps[2]).toBe(apps[0]);
        expect(apps[3]).toBe(apps[1]);
        expect(rows()).toBe(before + 2);
        expect(platform.repo.getLatestApplicationPublic(s.projectId)?.url).toBe("http://127.0.0.1:6599");
    });

    it("the project's own address written with a trailing slash is the same address: no new application row per run", async () => {
        const s = seedProject(platform, "Same place", "http://127.0.0.1:6599");
        addTest(platform, s, "a");
        const rows = () => platform.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM applications WHERE project_id = ?", s.projectId)!.n;
        const before = rows();
        const v = await call("POST", `/api/projects/${s.projectId}/validation`, { baseUrl: "http://127.0.0.1:6599/" });
        expect(v.status, JSON.stringify(v.body)).toBe(202);
        expect(platform.repo.getJob(v.body.jobId)!.applicationId).toBe(s.appId);
        platform.repo.setJobStatus(v.body.jobId, "COMPLETED");
        const token = (await call("POST", `/api/projects/${s.projectId}/triggers`, { label: "Same", allowUrl: true })).body.token;
        const run = await call("POST", `/api/triggers/${token}/run`, { url: "http://127.0.0.1:6599" });
        expect(run.status, JSON.stringify(run.body)).toBe(202);
        expect(platform.repo.getJob(run.body.jobId)!.applicationId).toBe(s.appId);
        expect(rows()).toBe(before);
    });
});

describe("a scheduled run against a named environment (pipelines-8)", () => {
    it("sends a run-failed alert named after the environment, and adds no trend point", async () => {
        const s = seedProject(platform, "Staging nightly");
        const a = addTest(platform, s, "a");
        const got: Array<Record<string, any>> = [];
        const rx = http.createServer((req, res) => {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                got.push(JSON.parse(body));
                res.end("ok");
            });
        });
        await new Promise<void>((r) => rx.listen(0, "127.0.0.1", r));
        try {
            const ch = await call("POST", `/api/projects/${s.projectId}/alert-channels`, { kind: "webhook", url: `http://127.0.0.1:${(rx.address() as { port: number }).port}/hook` });
            expect(ch.status, JSON.stringify(ch.body)).toBe(201);
            const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "environment", environment: "staging", testIds: [a], trigger: "schedule" });
            const exec = platform.repo.addExecution({ testId: a, scriptId: s.scripts.get("a")!, jobId: job.id, attempt: 1, status: "failed", durationMs: 5, error: "Expected status 200, got 500", startedAt: new Date().toISOString(), steps: [] });
            platform.db.run("UPDATE test_executions SET environment = 'staging' WHERE id = ?", exec);
            platform.repo.setJobStatus(job.id, "PARTIALLY_COMPLETED");
            const services = getScheduleServices(platform);
            await services.onJobFinished(platform.repo.getJob(job.id)!);
            await services.flush();
            expect(got).toHaveLength(1);
            expect(got[0]).toMatchObject({ event: "run_failed", project: { name: "Staging nightly (staging)" } });
            expect(JSON.stringify(got[0])).toContain("Expected status 200, got 500");
            expect(platform.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM run_summaries WHERE job_id = ?", job.id)?.n).toBe(0);
        } finally {
            rx.close();
        }
    });
});

describe("environment alerts remember apart from the main run (pipelines-8)", () => {
    it("the main run failing a test does not silence the environment's alert for it, and the environment passing does not reset the main run's", async () => {
        const s = seedProject(platform, "Two places");
        const a = addTest(platform, s, "a");
        const got: Array<Record<string, any>> = [];
        const rx = http.createServer((req, res) => {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                got.push(JSON.parse(body));
                res.end("ok");
            });
        });
        await new Promise<void>((r) => rx.listen(0, "127.0.0.1", r));
        const services = getScheduleServices(platform);
        const run = async (environment: string | undefined, status: "passed" | "failed") => {
            const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: environment ? "environment" : "validate", ...(environment ? { environment } : {}), testIds: [a], trigger: "schedule" });
            const exec = platform.repo.addExecution({ testId: a, scriptId: s.scripts.get("a")!, jobId: job.id, attempt: 1, status, durationMs: 5, ...(status === "failed" ? { error: "Expected status 200, got 500" } : {}), startedAt: new Date().toISOString(), steps: [] });
            if (environment) platform.db.run("UPDATE test_executions SET environment = ? WHERE id = ?", environment, exec);
            else platform.repo.updateTest(a, { validationStatus: status === "passed" ? "VALIDATED" : "FAILED_VALIDATION", reason: status === "passed" ? null : "Expected status 200, got 500" });
            platform.repo.setJobStatus(job.id, status === "passed" ? "COMPLETED" : "PARTIALLY_COMPLETED");
            await services.onJobFinished(platform.repo.getJob(job.id)!);
            await services.flush();
            return got.splice(0).map((m) => m.project.name as string);
        };
        try {
            const ch = await call("POST", `/api/projects/${s.projectId}/alert-channels`, { kind: "webhook", url: `http://127.0.0.1:${(rx.address() as { port: number }).port}/hook` });
            expect(ch.status, JSON.stringify(ch.body)).toBe(201);
            expect(await run(undefined, "failed")).toEqual(["Two places"]);
            expect(await run("staging", "failed")).toEqual(["Two places (staging)"]);
            expect(await run("staging", "passed")).toEqual([]);
            expect(await run(undefined, "failed")).toEqual([]); // still the same failure of the main run: not repeated
        } finally {
            rx.close();
        }
    });

    it("one environment's results are never compared with another's: no regression or recovered between production and staging", async () => {
        const s = seedProject(platform, "Prod and staging");
        const a = addTest(platform, s, "a");
        const got: Array<Record<string, any>> = [];
        const rx = http.createServer((req, res) => {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                got.push(JSON.parse(body));
                res.end("ok");
            });
        });
        await new Promise<void>((r) => rx.listen(0, "127.0.0.1", r));
        const services = getScheduleServices(platform);
        const run = async (environment: string, status: "passed" | "failed") => {
            const job = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "environment", environment, testIds: [a], trigger: "schedule" });
            const exec = platform.repo.addExecution({ testId: a, scriptId: s.scripts.get("a")!, jobId: job.id, attempt: 1, status, durationMs: 5, ...(status === "failed" ? { error: "Expected status 200, got 500" } : {}), startedAt: new Date().toISOString(), steps: [] });
            platform.db.run("UPDATE test_executions SET environment = ? WHERE id = ?", environment, exec);
            platform.repo.setJobStatus(job.id, status === "passed" ? "COMPLETED" : "PARTIALLY_COMPLETED");
            await services.onJobFinished(platform.repo.getJob(job.id)!);
            await services.flush();
            return got.splice(0).map((m) => `${m.project.name}: ${(m.events as string[]).join(",")}`);
        };
        try {
            const ch = await call("POST", `/api/projects/${s.projectId}/alert-channels`, { kind: "webhook", url: `http://127.0.0.1:${(rx.address() as { port: number }).port}/hook`, events: ["run_failed", "regression", "recovered"] });
            expect(ch.status, JSON.stringify(ch.body)).toBe(201);
            expect(await run("production", "failed")).toEqual(["Prod and staging (production): run_failed"]);
            expect(await run("staging", "passed")).toEqual([]);
            expect(await run("production", "failed")).toEqual([]);
            expect(await run("staging", "failed")).toEqual(["Prod and staging (staging): run_failed"]);
            expect(await run("production", "passed")).toEqual([]);
        } finally {
            rx.close();
        }
    });
});

describe("a deploy while the project is busy (pipelines-9)", () => {
    it("is queued behind the running job, and a newer deploy replaces the one still waiting", async () => {
        const services = getScheduleServices(platform); // wires the ended-job hook
        const s = seedProject(platform, "Busy shop");
        addTest(platform, s, "a");
        const running = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.tests.get("a")!] });
        platform.repo.setJobStatus(running.id, "VALIDATING");
        const token = (await call("POST", `/api/projects/${s.projectId}/triggers`, { label: "CI" })).body.token;
        const first = await call("POST", `/api/triggers/${token}/run`, { commit: "aaaaaaa" });
        expect(first.status, JSON.stringify(first.body)).toBe(202);
        expect(first.body.state).toBe("queued");
        // Only the project's own queued jobs: other tests left theirs.
        const others = () => platform.db.all<{ id: string }>("SELECT id FROM generation_jobs WHERE status = 'QUEUED' AND project_id <> ?", s.projectId).map((r) => r.id);
        expect(platform.repo.claimNextJob(60_000, "w", undefined, others())).toBeUndefined(); // waits behind the running job

        platform.db.run("UPDATE trigger_tokens SET last_run_at = NULL"); // past the one-run-per-30-seconds limit
        const second = await call("POST", `/api/triggers/${token}/run`, { commit: "bbbbbbb" });
        expect(second.status, JSON.stringify(second.body)).toBe(202);
        expect(platform.repo.getJob(first.body.jobId)).toMatchObject({ status: "FAILED", error: "Replaced by a newer deploy (commit bbbbbbb): only the newest waiting deploy runs." });
        // It never ran: no failed run on the trend (so no "run failed" alert and no red check on its pull request either).
        await services.flush();
        expect(platform.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM run_summaries WHERE job_id = ?", first.body.jobId)?.n).toBe(0);

        platform.repo.setJobStatus(running.id, "COMPLETED");
        expect(platform.repo.claimNextJob(60_000, "w", undefined, others())?.id).toBe(second.body.jobId);
    });

    it("a newer deploy that is refused leaves the waiting one to run (reliability r6)", async () => {
        getScheduleServices(platform);
        const s = seedProject(platform, "Refused shop");
        addTest(platform, s, "a");
        const running = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [s.tests.get("a")!] });
        platform.repo.setJobStatus(running.id, "VALIDATING");
        const token = (await call("POST", `/api/projects/${s.projectId}/triggers`, { label: "CI" })).body.token;
        const first = await call("POST", `/api/triggers/${token}/run`, { commit: "ccccccc" });
        expect(first.status, JSON.stringify(first.body)).toBe(202);
        platform.db.run("UPDATE trigger_tokens SET last_run_at = NULL");
        // The job gate refuses the newer run (no runner can take it now): nothing new is queued, so the waiting deploy must stay.
        const gate = platform.repo.jobGate;
        platform.repo.jobGate = async () => {
            throw new HttpError(409, "No runner can take this run right now.");
        };
        try {
            const second = await call("POST", `/api/triggers/${token}/run`, { commit: "ddddddd" });
            expect(second.status, JSON.stringify(second.body)).toBe(409);
        } finally {
            platform.repo.jobGate = gate;
        }
        expect(platform.repo.getJob(first.body.jobId)?.status).toBe("QUEUED");
        platform.repo.setJobStatus(running.id, "COMPLETED");
    });
});

describe("deploy callbacks left by a stopped process (reliability r6)", () => {
    it("are sent when the platform starts again, with the same deliveryId as any earlier delivery", async () => {
        getScheduleServices(platform);
        const got: Array<Record<string, any>> = [];
        const rx = http.createServer((req, res) => {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => (got.push(JSON.parse(body)), res.end("ok")));
        });
        await new Promise<void>((r) => rx.listen(0, "127.0.0.1", r));
        try {
            const s = seedProject(platform, "Restarted shop");
            addTest(platform, s, "a");
            const token = (await call("POST", `/api/projects/${s.projectId}/triggers`, { label: "CI" })).body.token;
            const callbackUrl = `http://127.0.0.1:${(rx.address() as { port: number }).port}/done`;
            const half = await call("POST", `/api/triggers/${token}/run`, { callbackUrl });
            // It started, so the next deploy does not replace it.
            platform.db.run("UPDATE generation_jobs SET status = 'VALIDATING', started_at = ? WHERE id = ?", new Date().toISOString(), half.body.jobId);
            platform.db.run("UPDATE trigger_tokens SET last_run_at = NULL");
            const unsent = await call("POST", `/api/triggers/${token}/run`, { callbackUrl, commit: "eeeeeee" });
            expect([half.status, unsent.status], JSON.stringify([half.body, unsent.body])).toEqual([202, 202]);
            // The process stopped after the runs ended: one callback was being sent (it may have arrived), the other never started.
            for (const r of [half, unsent]) platform.repo.setJobStatus(r.body.jobId, "COMPLETED");
            platform.db.run("UPDATE trigger_runs SET callback_state = 'sending' WHERE job_id = ?", half.body.jobId);
            expect(await getTriggerServices(platform).resendUnsent()).toBe(2);
            expect(got.map((b) => b.deliveryId).sort()).toEqual([half.body.jobId, unsent.body.jobId].sort());
            for (const r of [half, unsent]) expect(platform.db.get<{ s: string }>("SELECT callback_state AS s FROM trigger_runs WHERE job_id = ?", r.body.jobId)?.s).toBe("sent");
        } finally {
            rx.close();
        }
    });
});

describe("the JUnit file follows --fail-on (pipelines-11)", () => {
    const report = (tests: Array<Partial<CiTest>>, failOn: CiReport["gate"]["failOn"]) =>
        ({
            project: { name: "Shop" },
            gate: { failOn, failOnFailedValidation: true, passed: true, reasons: [], exitCode: 0 },
            tests: tests.map((t, i) => ({ id: `t${i}`, testId: `WEB-00${i}`, title: "A page", suite: "Web", kind: "web", type: "ui", priority: "high", validation: "NEEDS_REVIEW", durationMs: 10, attempts: 1, evidence: [], ...t })),
        }) as unknown as CiReport;

    it("a finding below --fail-on is a passing case with the finding in its output; one at it fails", () => {
        const low = { outcome: "finding" as const, severity: "low" as const, reason: "Visual change on the header" };
        const xml = renderJunit(report([low], "high"));
        expect(xml).toContain('failures="0"');
        expect(xml).toContain("<system-out>low finding below --fail-on high: Visual change on the header</system-out>");
        expect(renderJunit(report([low], "low"))).toContain('failures="1"');
    });

    it("a test held because a shared part changed is a failure, as in the gate", () => {
        const xml = renderJunit(report([{ outcome: "not_run", heldBack: true, validation: "VALIDATED", reason: DEPENDENCY_CHANGED }], "high"));
        expect(xml).toContain('failures="1"');
        expect(renderJunit(report([{ outcome: "not_run", validation: "VALIDATED", reason: "Not run in this run." }], "high"))).toContain('skipped="1"');
    });
});

describe("the CI page (pipelines-12)", () => {
    it("links only to files that exist", () => {
        const doc = path.resolve(import.meta.dirname, "../../../docs/features/integrations/ci.md");
        const links = [...fs.readFileSync(doc, "utf8").matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]!).filter((l) => !/^[a-z]+:/i.test(l));
        expect(links.length).toBeGreaterThan(0);
        expect(links.filter((l) => !fs.existsSync(path.resolve(path.dirname(doc), l)))).toEqual([]);
    });
});
