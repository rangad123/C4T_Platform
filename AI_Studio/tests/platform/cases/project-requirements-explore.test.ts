/**
 * The project's requirements as an exploration reads them: only whole requirements go in, those that do not fit are named on the job,
 * and a schedule's exploration reads them as the Explore route does. No worker runs: jobs are only queued and read back.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { REQUIREMENTS_MAX_CHARS } from "../../../src/engine/requirements/extract.js";
import { storedRequirements } from "../../../src/engine/requirements/parse.js";
import { startScheduledJob } from "../../../src/platform/automation/scheduler.js";
import type { Schedule } from "../../../src/platform/automation/schedule-store.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { addProjectRequirements, RequirementStore } from "../../../src/platform/cases/requirement-store.js";
import { startHeartbeat } from "../../../src/platform/ops/heartbeat.js";
import { buildServer } from "../../../src/platform/server.js";

const KEY = "req-explore-key-7d21a9";
let dataDir = "";
let platform: Platform;
let stopBeat: (() => void) | undefined;
let app: Awaited<ReturnType<typeof buildServer>>;

const call = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as "GET", url, headers: { "x-api-key": KEY }, ...(payload !== undefined ? { payload: payload as object } : {}) }).then((r) => ({ status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body }));

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-req-explore-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, API_KEY: KEY, WORKER_EMBEDDED: "false", SCHEDULER_ENABLED: "false", SECRET_KEY: "req-explore-secret-0123456789abcdef" }));
    // A worker in another process says it is alive, so explorations are queued (and nothing here runs them).
    stopBeat = startHeartbeat(platform.db);
    app = await buildServer(platform);
});
afterAll(async () => {
    stopBeat?.();
    await app?.close();
    platform?.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

async function newProject(name: string): Promise<string> {
    const r = await call("POST", "/api/projects", { name });
    expect(r.status).toBe(201);
    return r.body.id as string;
}

/** 300 requirements of about 780 characters each: more than one exploration reads. */
const many = Array.from({ length: 300 }, (_, i) => ({
    ref: `REQ-${i + 1}`,
    title: `Rule number ${i + 1}`,
    description: `${"The shop keeps every order of a customer for later reading. ".repeat(10)}Case ${i + 1}.`,
    acceptanceCriteria: `The password has at least 12 characters\nRule ${i + 1} holds on every page`,
}));

describe("the project's requirements in an exploration", () => {
    it("go in whole, as many as fit, and the rest are named", async () => {
        const pid = await newProject("Many requirements");
        await new RequirementStore(platform.db.sql).importMany(pid, many, "typed");
        const options: { requirementsText?: string; requirementsName?: string } = {};
        const left = await addProjectRequirements(platform.db.sql, pid, options);
        expect(options.requirementsText!.length).toBeLessThanOrEqual(REQUIREMENTS_MAX_CHARS);
        const read = storedRequirements(options.requirementsText!)!;
        expect(left.length).toBeGreaterThan(0);
        expect(read.length + left.length).toBe(300);
        const byRef = new Map(many.map((r) => [r.ref, r]));
        for (const r of read) {
            const record = byRef.get(r.id)!;
            expect(r.description).toBe(record.description.trim());
            expect(r.acceptanceCriteria).toEqual(record.acceptanceCriteria.split("\n"));
        }
        expect(new Set([...read.map((r) => r.id), ...left])).toEqual(new Set(many.map((r) => r.ref)));
    });

    it("are read by a schedule's exploration as by Explore, and those that did not fit are said on the job", async () => {
        const pid = await newProject("Scheduled requirements");
        await new RequirementStore(platform.db.sql).importMany(pid, many, "typed");
        expect((await call("POST", `/api/projects/${pid}/test-generation`, { url: "https://shop.example/", plan: true })).status).toBe(202);
        platform.db.run("UPDATE generation_jobs SET status = 'FAILED' WHERE project_id = ?", pid);

        const job = await startScheduledJob(platform.repo, { id: "s-reqs", projectId: pid, name: "Nightly", kind: "generate", retryFailures: 0, createdBy: null } as unknown as Schedule);
        expect(job.options.requirementsText).toContain("REQ-1\nTitle: Rule number 1");
        const note = platform.repo.listEvents(job.id).find((e) => e.kind === "requirements_left_out");
        expect(note?.message).toMatch(/^\d+ requirements did not fit in what one exploration reads and were not planned: REQ-\d+/);
    });
});
