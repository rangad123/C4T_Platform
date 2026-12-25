/**
 * What a runner may store as a job artifact through the sink (CP2 L-2), on a real platform database and object store, no browser:
 * the text artifacts the platform writes itself from a validated part of the result (the exploration record) or the job's summary
 * (plan, application model) cannot be planted through saveTextArtifact, nor a text under one of their file names; a finding's screenshot
 * must be a JPEG (by its bytes) under a .jpg name and within the size a finding keeps (or a PNG under a .png name, up to its own cap).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { FRAME_LIMITS, PNG_PICTURE_MAX_BYTES } from "../../../src/engine/frames/shoot.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { forgetExploreSink, handleExploreSink } from "../../../src/platform/explore/sink.js";
import type { ExploreTaskRef } from "../../../src/platform/explore/task.js";
import { HttpError } from "../../../src/platform/http/http-error.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";

let platform: Platform;
let dataDir: string;

beforeAll(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-explore-artifacts-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, LLM_PROVIDER: "anthropic" }));
});

afterAll(() => {
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

let n = 0;
async function newTask(): Promise<{ task: ExploreTaskRef }> {
    const { repo } = platform;
    const projectId = repo.createProject({ name: `Artifacts ${Math.random()}` }).id as string;
    const appId = repo.createApplication(projectId, "http://127.0.0.1:9045", { ...DEFAULT_JOB_OPTIONS }, undefined);
    const job = await repo.createJob(projectId, appId, { ...DEFAULT_JOB_OPTIONS });
    return { task: { taskId: `artifacts-task-${++n}`, attempt: 1, jobId: job.id, projectId, agentId: "agent-1" } };
}

describe("artifacts a runner sends", () => {
    const refusal = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(HttpError);

    it("a text artifact the platform keeps from a result field, or one under such a file name, cannot be planted (CP2 L-2)", async () => {
        const { task } = await newTask();
        const record = JSON.stringify({ stopReason: "objectives_done", actionLog: [], coverage: {} });
        for (const [kind, name] of [["exploration", "exploration.json"], ["exploration", "other.json"], ["plan", "plan.json"], ["app-model", "application-model.json"], ["screenshot", "x.json"], ["report", "exploration.json"], ["report", "plan.json"], ["report", "WEB-001-finding-1.jpg"]] as const)
            await refusal(handleExploreSink(platform, task, { calls: [{ method: "saveTextArtifact", kind, name, content: record }] }));
        expect(platform.repo.listArtifacts({ jobId: task.jobId })).toEqual([]);
        // The engine's own text artifacts still arrive.
        await handleExploreSink(platform, task, { calls: [{ method: "saveTextArtifact", kind: "requirements-coverage", name: "requirements-coverage.json", content: "{}" }] });
        expect((platform.repo.listArtifacts({ jobId: task.jobId }) as Array<{ kind: string }>).map((a) => a.kind)).toEqual(["requirements-coverage"]);
        await forgetExploreSink(task.taskId);
    });

    it("a finding's screenshot must be a JPEG under a .jpg name and within the cap (CP2 L-2)", async () => {
        const { task } = await newTask();
        const img = (name: string, bytes: Buffer) => handleExploreSink(platform, task, { calls: [{ method: "saveImageArtifact", kind: "screenshot", file: { name, data: bytes.toString("base64") } }] });
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
        await refusal(img("WEB-001-finding-1.jpg", Buffer.from("<html><script>alert(1)</script></html>")));
        await refusal(img("WEB-001-finding-1.jpg", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
        await refusal(img("exploration.json", jpeg));
        await refusal(img("WEB-001-finding-1.html", jpeg));
        await refusal(img("WEB-001-finding-1.jpg", Buffer.concat([jpeg, Buffer.alloc(FRAME_LIMITS.maxBytes)])));
        expect(platform.repo.listArtifacts({ jobId: task.jobId })).toEqual([]);
        const ok = (await img("WEB-001-finding-1.jpg", jpeg)) as { results: unknown[] };
        expect(typeof ok.results[0]).toBe("string");
        await forgetExploreSink(task.taskId);
    });

    it("a Localization finding's picture may be a PNG under a .png name within its own cap, and is stored as image/png (and nothing else passes as one)", async () => {
        const { task } = await newTask();
        const img = (name: string, bytes: Buffer) => handleExploreSink(platform, task, { calls: [{ method: "saveImageArtifact", kind: "screenshot", file: { name, data: bytes.toString("base64") } }] });
        const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const png = Buffer.concat([sig, Buffer.alloc(FRAME_LIMITS.maxBytes + 10, 1)]);
        await refusal(img("finding-1.png", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9])));
        await refusal(img("finding-1.png", Buffer.from("<html></html>")));
        await refusal(img("finding-1.png", Buffer.concat([sig, Buffer.alloc(PNG_PICTURE_MAX_BYTES)])));
        await refusal(img("finding-1.jpg", png));
        await refusal(img("finding-1.gif", png));
        expect(platform.repo.listArtifacts({ jobId: task.jobId })).toEqual([]);
        const ok = (await img("finding-1.png", png)) as { results: string[] };
        expect(typeof ok.results[0]).toBe("string");
        const kept = platform.repo.listArtifacts({ jobId: task.jobId }) as Array<{ kind: string; path: string }>;
        expect(kept).toHaveLength(1);
        expect(kept[0]).toMatchObject({ kind: "screenshot" });
        expect(kept[0]!.path).toMatch(/finding-1\.png$/);
        const stored = await platform.store.getBytes(kept[0]!.path);
        expect(Buffer.from(stored).subarray(0, 8).equals(sig)).toBe(true);
        await forgetExploreSink(task.taskId);
    });

    it("an environment's evidence stays in this project's files whatever name the runner sends for the environment", async () => {
        const { task } = await newTask();
        const other = await newTask();
        const spec = { testId: "WEB-001", title: "Home WEB-001", kind: "web", category: "Smoke", priority: "high", steps: [{ action: "navigate", url: "/" }] };
        const h = ((await handleExploreSink(platform, task, { calls: [{ method: "createTest", spec, framework: "playwright", validation: "PENDING" }] })) as { results: Array<{ id: string; testId: string }> }).results[0]!;
        // Five ".." climb out of <project>/_artifacts/<test>/job-<id>/ into the other project's files.
        const environment = `x/../../../../../${other.task.projectId}/_baselines/WEB-001`;
        const run = { testId: "WEB-001", status: "failed", durationMs: 1, failedStepIndex: 0, steps: [], responses: [], artifacts: [{ kind: "screenshot", file: { name: "shot.png", data: Buffer.from("not the other project's picture").toString("base64") } }] };
        await handleExploreSink(platform, task, { calls: [{ method: "recordEnvironment", h, scriptId: null, r: { environment, status: "failed", run }, startedAt: "2026-12-24T00:00:00.000Z" }] }).catch(() => undefined);
        for (const a of platform.repo.listArtifacts({ jobId: task.jobId }) as Array<{ path: string }>) expect(a.path.startsWith(`${task.projectId}/`)).toBe(true);
        expect(await platform.store.list(`${other.task.projectId}/`)).toEqual([]);
        await forgetExploreSink(task.taskId);
    });
});
