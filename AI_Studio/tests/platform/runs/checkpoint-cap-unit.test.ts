/**
 * Every web exploration stores a full checkpoint for Retry, so a project keeps only its newest one per agent (owner, 2026-11-29):
 * storing a new one deletes the agent's older ones, row and file (explore-resume.ts dropOlderCheckpoints). The one a queued or running
 * Retry/Continue starts from, and the one of a run still queued or running, are never deleted, also through a chain of continues that
 * kept none of their own. No browser, no AI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { CHECKPOINT_ARTIFACT, CHECKPOINT_FILE, type ExploreCheckpoint } from "../../../src/engine/orchestrator.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { loadCheckpoint, resumeFrom } from "../../../src/platform/explore/resume.js";
import { DEFAULT_JOB_OPTIONS, type JobOptions } from "../../../src/platform/repo.js";
import { RepoSink } from "../../../src/platform/runs/repo-sink.js";
import { seedProject, type Seed } from "../../fixtures/dashboard-seed.js";

const checkpoint = (stage: ExploreCheckpoint["stage"], marker: string): ExploreCheckpoint =>
    ({ version: 1, stage, model: { origin: `http://${marker}.test`, pages: [], apis: [] }, specBaseTrusted: false, accessReach: [], apiAccess: [] }) as unknown as ExploreCheckpoint;

describe("only the newest checkpoint per agent per project is kept", () => {
    let platform: Platform;
    let dir = "";
    let A: Seed;
    let B: Seed;
    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-ckpt-cap-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, SECRET_KEY: "ckpt-cap-test-secret-key-0123456789", API_KEY: "ckpt-cap-key-0123", SCHEDULER_ENABLED: "false" }));
        A = seedProject(platform, "Cap A");
        B = seedProject(platform, "Cap B");
    });
    afterAll(() => {
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const job = async (s: Seed, options: Partial<JobOptions>, status = "DISCOVERING") => {
        const j = await platform.repo.createJob(s.projectId, s.appId, { ...DEFAULT_JOB_OPTIONS, ...options });
        platform.db.run("UPDATE generation_jobs SET status = ? WHERE id = ?", status, j.id);
        return j.id;
    };
    const finish = (jobId: string, status = "FAILED") => platform.db.run("UPDATE generation_jobs SET status = ? WHERE id = ?", status, jobId);
    const store = async (s: Seed, jobId: string, c: ExploreCheckpoint) => {
        await new RepoSink(platform.repo, platform.store, { id: jobId, projectId: s.projectId, applicationId: s.appId }).saveTextArtifact(CHECKPOINT_ARTIFACT, CHECKPOINT_FILE, JSON.stringify(c));
    };
    const rows = (jobId: string) => platform.db.all<{ path: string }>("SELECT path FROM artifacts WHERE job_id = ? AND kind = ?", jobId, CHECKPOINT_ARTIFACT);
    const fileOf = (s: Seed, jobId: string) => path.posix.join(s.projectId, "_artifacts", jobId, CHECKPOINT_FILE);
    const origin = async (jobId: string) => (await loadCheckpoint(platform.repo, platform.store, jobId))?.model.origin;

    it("a new checkpoint deletes the same agent's older one, row and file; other agents and other projects keep theirs", async () => {
        const old = await job(A, { agentId: "ux" as never });
        await store(A, old, checkpoint("discovered", "old"));
        finish(old, "COMPLETED");
        const otherAgent = await job(A, { agentId: "accessibility" as never });
        await store(A, otherAgent, checkpoint("discovered", "a11y"));
        finish(otherAgent);
        const otherProject = await job(B, { agentId: "ux" as never });
        await store(B, otherProject, checkpoint("discovered", "b"));
        finish(otherProject);

        const next = await job(A, { agentId: "ux" as never });
        await store(A, next, checkpoint("discovered", "next"));

        expect(rows(old)).toEqual([]);
        expect(await platform.store.exists(fileOf(A, old))).toBe(false);
        expect(await origin(next)).toBe("http://next.test");
        expect(await origin(otherAgent)).toBe("http://a11y.test");
        expect(await origin(otherProject)).toBe("http://b.test");
    });

    it("a run's second checkpoint replaces its first, and the file both share stays", async () => {
        const j = await job(A, { agentId: "security" as never });
        await store(A, j, checkpoint("discovered", "first"));
        await store(A, j, checkpoint("understood", "second"));
        expect(rows(j)).toHaveLength(1);
        expect(await platform.store.exists(fileOf(A, j))).toBe(true);
        expect((await loadCheckpoint(platform.repo, platform.store, j))?.stage).toBe("understood");
    });

    it("never deletes the checkpoint a queued or running Retry/Continue starts from, also through a continue that kept none", async () => {
        const failed = await job(A, { agentId: "responsive-ui" as never });
        await store(A, failed, checkpoint("discovered", "failed"));
        finish(failed);
        // A Retry that failed before it kept a checkpoint, and a queued Retry of that Retry: both start from `failed`'s checkpoint.
        const retry = await job(A, { agentId: "responsive-ui" as never, resumeFrom: failed });
        finish(retry);
        const retryOfRetry = await job(A, { agentId: "responsive-ui" as never, resumeFrom: retry }, "QUEUED");

        const newer = await job(A, { agentId: "responsive-ui" as never });
        await store(A, newer, checkpoint("discovered", "newer"));
        expect(await origin(retryOfRetry)).toBe("http://failed.test");
        expect(await platform.store.exists(fileOf(A, failed))).toBe(true);

        // Once nothing waits on it, the next checkpoint the agent stores deletes it.
        finish(retryOfRetry, "COMPLETED");
        finish(newer, "COMPLETED");
        const last = await job(A, { agentId: "responsive-ui" as never });
        await store(A, last, checkpoint("discovered", "last"));
        expect(rows(failed)).toEqual([]);
        expect(rows(newer)).toEqual([]);
        expect(await origin(last)).toBe("http://last.test");
        // A Retry of the replaced run now starts from the beginning, and says so before it is chosen.
        expect(await resumeFrom(platform.repo, platform.store, failed)).toBe("start");
        expect(await resumeFrom(platform.repo, platform.store, last)).toBe("pages");
    });

    it("never deletes the checkpoint of a run that is still queued or running", async () => {
        const running = await job(A, { agentId: "api" as never });
        await store(A, running, checkpoint("understood", "running"));
        const queued = await job(A, { agentId: "api" as never }, "QUEUED");
        await store(A, queued, checkpoint("discovered", "queued"));
        const other = await job(A, { agentId: "api" as never });
        await store(A, other, checkpoint("discovered", "other"));
        expect(await origin(running)).toBe("http://running.test");
        expect(await origin(queued)).toBe("http://queued.test");
        // Once it ended, the next one deletes it.
        finish(running);
        finish(queued);
        await store(A, other, checkpoint("understood", "other2"));
        expect(rows(running)).toEqual([]);
        expect(rows(queued)).toEqual([]);
        expect(rows(other)).toHaveLength(1);
    });
});
