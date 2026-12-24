/**
 * One project's jobs never run at the same time (repo.ts claimNextJob). A deploy's run may be queued while the project's older run waits
 * for its owner's offline runner (the dispatch worker skips it): when that older run's runner comes back, it waits behind the running deploy.
 *
 *   node scripts/with-lock.mjs q5 -- npx vitest run -c vitest.fast.config.ts tests/platform/reliability/claim-apart-unit.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";

let platform: Platform;
let dir: string;

beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-claim-apart-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", SECRET_KEY: "claim-apart-secret-key-0123456789" }));
});
afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("a running deploy run holds its project", () => {
    it("an older run that was left in the queue is not claimed while the deploy's run is running", async () => {
        const { repo } = platform;
        const project = repo.createProject({ name: "Claim apart" });
        const appId = repo.createApplication(String(project.id), "http://127.0.0.1:9/", {});
        const older = await repo.createJob(String(project.id), appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [] });
        const deploy = await repo.createJob(String(project.id), appId, { ...DEFAULT_JOB_OPTIONS, mode: "validate", testIds: [], trigger: "deploy" });
        // The dispatch worker leaves the older run queued (its owner's runner is offline) and takes the deploy's.
        expect(repo.claimNextJob(60_000, "w", undefined, [older.id])?.id).toBe(deploy.id);
        // The runner is back: the older run must wait for the deploy's run to end.
        expect(repo.claimNextJob(60_000, "w")).toBeUndefined();
        repo.setJobStatus(deploy.id, "COMPLETED");
        expect(repo.claimNextJob(60_000, "w")?.id).toBe(older.id);
    });
});
