/**
 * r4-flaky-4: the run page says "Passed, unreliable" only for a test that failed and then passed with the same script, as the trends,
 * the unreliable-tests panel and the alerts count it (quality/trends.ts). A test that failed, was repaired and then passed with its new
 * script is not unreliable. No browser, no AI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildRunDetail } from "../../../src/platform/runs/run-view.js";

let platform: Platform;
let dir = "";
beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-run-view-flaky-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "run-view-flaky-secret-0123456789abcdef" } as never));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the run page's unreliable mark", () => {
    it("marks a fail then pass of one script, not a pass after a repair", async () => {
        const repo = platform.repo;
        const pid = repo.createProject({ name: "Shop" }).id as string;
        const appId = repo.createApplication(pid, "http://127.0.0.1:6537", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(pid, "General", "general");
        const job = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS })).id as string;
        const make = (k: number) => {
            const spec = TestSpecSchema.parse({ testId: `WEB-00${k}`, title: `Check ${k}`, kind: "web", steps: [{ action: "navigate", url: "/" }] });
            return repo.insertTest({ projectId: pid, suiteId: suite, jobId: job, spec, framework: "playwright", validationStatus: "VALIDATED" });
        };
        const script = (t: string, v: number) => repo.addScript(t, { framework: "playwright", filename: `${t}.spec.ts`, content: `// v${v}`, hash: `${t}-${v}`, storagePath: `${t}/general/${v}.spec.ts`, executable: true });
        const exec = (t: string, scriptId: string, attempt: number, status: string) => repo.addExecution({ testId: t, scriptId, jobId: job, attempt, status, durationMs: 10, startedAt: new Date(Date.now() + attempt).toISOString(), steps: [] });

        const repaired = make(1);
        exec(repaired, script(repaired, 1), 1, "failed");
        exec(repaired, script(repaired, 2), 2, "passed");
        const flaky = make(2);
        const same = script(flaky, 1);
        exec(flaky, same, 1, "failed");
        exec(flaky, same, 2, "passed");

        const rows = buildRunDetail(repo, repo.getJob(job)!).tests;
        expect(rows.map((r) => [r.testId, r.state, r.flaky ?? false])).toEqual([
            ["WEB-001", "passed", false],
            ["WEB-002", "passed", true],
        ]);
    });
});
